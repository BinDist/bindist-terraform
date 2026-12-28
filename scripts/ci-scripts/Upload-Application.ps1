<#
.SYNOPSIS
    Uploads a new version of an application to the distribution system.

.DESCRIPTION
    This script uploads one or more files as a new version using pre-signed S3 URLs
    for reliable uploads of any size. Upload all files of a version in one call: once
    the version exists, no files can be added to it.
    Supports both single-tenant (ApiKey) and multi-tenant (TenantId + Secret) modes.

.PARAMETER ApiKey
    Full API key for single-tenant mode. If provided, TenantId and Secret are ignored.

.PARAMETER TenantId
    The tenant ID for multi-tenant mode.

.PARAMETER Secret
    The API key secret for multi-tenant mode.

.PARAMETER FilePath
    Path to the file to upload (required). For a version with several files, a list of
    paths; wildcards are allowed. Put the main file first: the version shows its size
    and checksum. Signature files made earlier can be listed like any other file.

.PARAMETER CosignKey
    Path to a cosign private key. Signs every file and uploads the signatures with them,
    as "<file name>.sigstore.json". Files that already have such a file in the list are
    not signed again. Needs cosign v3 on the PATH, and the key's password in the
    COSIGN_PASSWORD environment variable. Nothing is sent to the public Sigstore services.

.PARAMETER ApplicationId
    The application ID (required).

.PARAMETER Version
    The version string (required).

.PARAMETER ReleaseNotes
    Optional release notes for this version.

.EXAMPLE
    .\Upload-Application.ps1 -ApiKey "your-api-key" -ApplicationId "myapp" -FilePath ".\myapp.exe" -Version "1.0.0"

.EXAMPLE
    .\Upload-Application.ps1 -TenantId "174385ac-..." -Secret "abc123..." -ApplicationId "myapp" -FilePath ".\myapp.exe" -Version "1.0.0"

.EXAMPLE
    .\Upload-Application.ps1 -ApiKey $env:API_KEY -ApplicationId "myapp" -FilePath ".\myapp.exe" -Version "2.0.0"

.EXAMPLE
    .\Upload-Application.ps1 -ApplicationId "myapp" -FilePath ".\myapp.tar.gz", ".\manifest.json", ".\manifest.sig" -Version "2.0.0"

.EXAMPLE
    .\Upload-Application.ps1 -ApplicationId "myapp" -FilePath ".\myapp.tar.gz", ".\readme.txt" -Version "2.0.0" -CosignKey ".\cosign.key"
#>

param(
    [Parameter(Mandatory=$false)]
    [string]$ApiKey,

    [Parameter(Mandatory=$false)]
    [string]$TenantId,

    [Parameter(Mandatory=$false)]
    [string]$Secret,

    [Parameter(Mandatory=$true)]
    [string[]]$FilePath,

    [Parameter(Mandatory=$true)]
    [string]$ApplicationId,

    [Parameter(Mandatory=$true)]
    [string]$Version,

    [Parameter(Mandatory=$false)]
    [string]$ReleaseNotes,

    [Parameter(Mandatory=$false)]
    [string]$CosignKey,

    [Parameter(Mandatory=$false)]
    [string]$ApiUrl = $(if ($env:BINDIST_API_URL) { $env:BINDIST_API_URL } else { "https://api.bindist.eu" })
)

$ErrorActionPreference = "Stop"

# Validate required parameters
if (-not $ApiUrl) {
    Write-Error "API URL is required. Set BINDIST_API_URL environment variable or use -ApiUrl parameter."
    exit 1
}

# Determine API key: single-tenant (ApiKey) or multi-tenant (TenantId.Secret)
if (-not $ApiKey) {
    $ApiKey = $env:API_KEY
}

if (-not $ApiKey) {
    if (-not $TenantId) { $TenantId = $env:TENANT_ID }
    if (-not $Secret) { $Secret = $env:API_SECRET }

    if ($TenantId -and $Secret) {
        $ApiKey = "$TenantId.$Secret"
    } else {
        Write-Error "Authentication required. Provide -ApiKey or both -TenantId and -Secret."
        exit 1
    }
}

$AdminApiKey = $ApiKey

# Files to upload, the main file first
$files = @()
foreach ($path in $FilePath) {
    $found = @()
    if (Test-Path $path) {
        $found = @(Get-Item $path | Where-Object { -not $_.PSIsContainer })
    }
    if ($found.Count -eq 0) {
        Write-Error "File not found: $path"
        exit 1
    }
    # A wildcard can repeat a file that is also listed by name
    $files += @($found | Where-Object { @($files | ForEach-Object { $_.FullName }) -cnotcontains $_.FullName })
}

# Signs with "cosign sign-blob" and returns the signature files
function New-CosignSignature {
    param([System.IO.FileInfo[]]$Files, [string]$Directory)

    # Without services in this file, cosign publishes key-based signatures in a public log
    $config = Join-Path $Directory "signing-config.json"
    & cosign signing-config create --out $config | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw "cosign failed. Version 3 is needed."
    }
    foreach ($file in $Files) {
        $bundle = Join-Path $Directory "$($file.Name).sigstore.json"
        & cosign sign-blob --yes --key $CosignKey --signing-config $config --bundle $bundle $file.FullName | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "cosign could not sign $($file.Name)"
        }
        Get-Item -LiteralPath $bundle
    }
}

$signatureDirectory = $null
try {
    if ($CosignKey) {
        if (-not (Test-Path -LiteralPath $CosignKey)) {
            throw "Cosign key not found: $CosignKey"
        }
        if (-not (Get-Command cosign -ErrorAction SilentlyContinue)) {
            throw "cosign is not on the PATH. See https://docs.sigstore.dev/cosign/system_config/installation/"
        }
        if ($null -eq $env:COSIGN_PASSWORD) {
            throw "Set the COSIGN_PASSWORD environment variable to the password of the cosign key."
        }
        $given = @($files | ForEach-Object { $_.Name })
        $toSign = @($files | Where-Object { $_.Name -notlike "*.sigstore.json" -and $given -cnotcontains "$($_.Name).sigstore.json" })
        if ($toSign.Count -gt 0) {
            Write-Host "Signing $($toSign.Count) file(s) with cosign..." -ForegroundColor Cyan
            $signatureDirectory = Join-Path ([System.IO.Path]::GetTempPath()) ([System.IO.Path]::GetRandomFileName())
            New-Item -ItemType Directory -Path $signatureDirectory | Out-Null
            $files += @(New-CosignSignature -Files $toSign -Directory $signatureDirectory)
        }
    }

    $twice = @($files | Group-Object -Property Name -CaseSensitive | Where-Object { $_.Count -gt 1 } | ForEach-Object { $_.Name })
    if ($twice.Count -gt 0) {
        throw "More than one file is named: $($twice -join ', ')"
    }

    Write-Host "Uploading application version..." -ForegroundColor Cyan
    Write-Host "  Application ID: $ApplicationId"
    Write-Host "  Version: $Version"

    $headers = @{
        "Authorization" = "Bearer $AdminApiKey"
        "Content-Type" = "application/json"
    }

    # Step 1: Get an upload URL for every file. This has to come before any file is
    # completed: that creates the version, and then no more URLs are given out.
    $uploads = @()
    foreach ($file in $files) {
        Write-Host "  File: $($file.Name) ($([math]::Round($file.Length / 1MB, 2)) MB)"
        $checksum = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLower()
        Write-Host "    Checksum: $checksum"

        $body = @{
            applicationId = $ApplicationId
            version = $Version
            fileName = $file.Name
            fileSize = $file.Length
            contentType = "application/octet-stream"
        }
        $uri = "$ApiUrl/v1/management/upload/large-url"
        $response = Invoke-RestMethod -Uri $uri -Method Post -Headers $headers -Body ($body | ConvertTo-Json)
        if (-not $response.success) {
            throw "Failed to get upload URL: $($response.error.message)"
        }
        $uploads += [pscustomobject]@{
            File = $file
            Checksum = $checksum
            UploadId = $response.data.uploadId
            UploadUrl = $response.data.uploadUrl
        }
    }

    # Step 2: Upload the files directly to S3
    foreach ($upload in $uploads) {
        Write-Host "Uploading $($upload.File.Name) to S3..." -ForegroundColor Gray
        $fileBytes = [System.IO.File]::ReadAllBytes($upload.File.FullName)
        Invoke-RestMethod -Uri $upload.UploadUrl -Method Put -Headers @{ "Content-Type" = "application/octet-stream" } -Body $fileBytes | Out-Null
    }

    # Step 3: Complete the uploads. Each one sets the version's size, checksum and
    # release notes again, so the main file goes last.
    [array]::Reverse($uploads)
    foreach ($upload in $uploads) {
        Write-Host "Completing $($upload.File.Name)..." -ForegroundColor Gray
        $completeBody = @{
            uploadId = $upload.UploadId
            applicationId = $ApplicationId
            version = $Version
            fileName = $upload.File.Name
            fileSize = $upload.File.Length
            checksum = $upload.Checksum
        }
        if ($ReleaseNotes) {
            $completeBody.releaseNotes = $ReleaseNotes
        }
        $uri = "$ApiUrl/v1/management/upload/large-complete"
        $response = Invoke-RestMethod -Uri $uri -Method Post -Headers $headers -Body ($completeBody | ConvertTo-Json)
        if (-not $response.success) {
            throw "$($response.error.message)"
        }
    }
} catch {
    Write-Error "Upload failed: $_"
    exit 1
} finally {
    if ($signatureDirectory) {
        Remove-Item -LiteralPath $signatureDirectory -Recurse -Force
    }
}

Write-Host ""
Write-Host "Upload successful!" -ForegroundColor Green
Write-Host ""
Write-Host "Version Details:" -ForegroundColor Yellow
Write-Host "  Version ID: $($response.data.versionId)"
Write-Host "  Application ID: $($response.data.applicationId)"
Write-Host "  Version: $($response.data.version)"
Write-Host "  Files: $($uploads.Count)"
Write-Host "  File Size: $($response.data.fileSize)"
Write-Host "  Checksum: $($response.data.checksum)"
Write-Host ""

return $response.data
