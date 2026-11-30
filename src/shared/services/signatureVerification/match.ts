/**
 * Trusted-signer matching.
 *
 * A trusted signer is configured by the tenant's Financial Admin. The
 * organisation name is required; everything else narrows the match further.
 * Matching is exact after normalisation — never fuzzy.
 */

export interface TrustedSigner {
  /** Must equal the signing certificate's O= after normalisation. */
  organization: string;
  /** Optional: must equal the certificate's C= (case-insensitive). */
  country?: string;
  /** Optional: Azure Trusted Signing per-identity EKU OID (1.3.6.1.4.1.311.97.…). */
  azureIdentityOid?: string;
  /** Optional: SHA-256 fingerprint of the bundled root the chain must end at. */
  rootFingerprint?: string;
  /** Free-form label for the admin UI. */
  label?: string;
}

export interface SignerIdentity {
  organization: string | null;
  country: string | null;
  ekus: string[];
  rootFingerprint: string | null;
}

export function normalizeOrganization(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function normalizeFingerprint(value: string): string {
  return value.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
}

export function matchesSigner(identity: SignerIdentity, pin: TrustedSigner): boolean {
  if (!identity.organization || !pin.organization.trim()) {
    return false;
  }
  if (normalizeOrganization(identity.organization) !== normalizeOrganization(pin.organization)) {
    return false;
  }
  if (pin.country && identity.country?.toUpperCase() !== pin.country.trim().toUpperCase()) {
    return false;
  }
  if (pin.azureIdentityOid && !identity.ekus.includes(pin.azureIdentityOid.trim())) {
    return false;
  }
  if (
    pin.rootFingerprint &&
    (!identity.rootFingerprint ||
      normalizeFingerprint(pin.rootFingerprint) !== normalizeFingerprint(identity.rootFingerprint))
  ) {
    return false;
  }
  return true;
}

/** Index of the first matching pin, or -1. */
export function findMatchingSigner(identity: SignerIdentity, pins: TrustedSigner[]): number {
  return pins.findIndex((p) => matchesSigner(identity, p));
}
