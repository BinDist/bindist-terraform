/**
 * Authenticode verification for PE files (.exe, .dll, .sys).
 *
 * verifyPeSignature() answers: is this file intact, signed by a certificate
 * that chains to a bundled root, valid at signing time, and — when the tenant
 * configured trusted signers — signed by one of them?
 *
 * Policy (see docs/SIGNED_EXECUTABLES_PLAN.md):
 *  - Every signature in the file (primary + nested) is checked. Any one that
 *    is intact, SHA-256 or stronger, anchored, valid at signing time and
 *    matching a trusted signer makes the file valid. Nested signatures live
 *    in unsigned attributes, so an attacker can add them but cannot forge one
 *    for a trusted signer.
 *  - Signing time comes from a verified timestamp; without one, `now`.
 *  - Roots embedded in the file are never trusted on their own.
 */

import { child, content, raw, readOid } from './der.js';
import {
  CMS_OID, digestAlgorithmName, parseSignedData, SignedData, verifySignerInfo,
} from './cms.js';
import { Certificate, formatName, isValidAt, nameAttr, OID } from './certificate.js';
import { buildChain } from './chain.js';
import { defaultRootStore, RootStore } from './roots.js';
import { verifyTimestamp } from './timestamp.js';
import { findMatchingSigner, SignerIdentity, TrustedSigner } from './match.js';
import { computeAuthenticodeDigests, PeLayout, readPeLayout, readSignatureBlob } from './pe.js';
import { ByteSource, guardedSource, SourceReadError } from './source.js';
import type { ArchiveEntryResult } from './archive.js';

export { verifyFileSignature } from './archive.js';
export type { ArchiveEntryResult } from './archive.js';
export { bufferSource, SourceReadError } from './source.js';
export type { ByteSource } from './source.js';
export type { TrustedSigner } from './match.js';
export { normalizeOrganization } from './match.js';

export type SignatureStatus =
  | 'unsigned'
  | 'valid'
  | 'invalid'
  | 'untrusted'
  | 'expired'
  | 'weak'
  | 'signer_mismatch'
  /** Archives only: something in it could not be examined. */
  | 'unchecked'
  | 'not_pe'
  | 'malformed';

export interface SignerSummary {
  subject: string;
  organization: string | null;
  commonName: string | null;
  country: string | null;
  /** EV certificates: company registration number. */
  registrationNumber: string | null;
  /** Azure Trusted Signing per-identity EKU, if present. */
  azureIdentityOid: string | null;
  issuer: string;
  certificateFingerprint: string;
  notBefore: string;
  notAfter: string;
}

export interface SignatureCheck {
  digestAlgorithm: string | null;
  nested: boolean;
  /** File digest, messageDigest and cryptographic signature all verified. */
  intact: boolean;
  signer: SignerSummary | null;
  /** Subjects from leaf to anchor. */
  chain: string[];
  trustedRoot: { name: string; fingerprint: string } | null;
  signingTime: string | null;
  timestampAuthority: string | null;
  validAtSigningTime: boolean;
  problems: string[];
}

export interface SignatureVerificationResult {
  status: SignatureStatus;
  reason: string | null;
  /** Signer of the signature that decided the status (if any). */
  signer: SignerSummary | null;
  signingTime: string | null;
  /** Index into the trustedSigners passed in, when one matched. */
  matchedSignerIndex: number | null;
  /** For an archive: one per signing certificate found in it. */
  signatures: SignatureCheck[];
  /** Archives only: every Windows executable, and anything that could not be examined. */
  entries?: ArchiveEntryResult[];
  verifiedAt: string;
}

export interface VerifyOptions {
  /** Trusted signers; empty or absent means "report only, no signer requirement". */
  trustedSigners?: TrustedSigner[];
  /** Verification time (defaults to now). Used when a signature has no valid timestamp. */
  now?: Date;
  roots?: RootStore;
}

const STRONG_DIGESTS = new Set(['sha256', 'sha384', 'sha512']);
const MAX_SIGNATURES = 8;

interface Evaluated {
  check: SignatureCheck;
  identity: SignerIdentity | null;
  good: boolean;
}

function summarize(cert: Certificate): SignerSummary {
  return {
    subject: formatName(cert.subject),
    organization: nameAttr(cert.subject, OID.O) ?? null,
    commonName: nameAttr(cert.subject, OID.CN) ?? null,
    country: nameAttr(cert.subject, OID.C) ?? null,
    registrationNumber: nameAttr(cert.subject, OID.SERIAL_NUMBER) ?? null,
    azureIdentityOid:
      cert.eku.find((e) => e.startsWith(OID.AZURE_IDENTITY_ARC) && e !== OID.AZURE_GENERIC) ?? null,
    issuer: formatName(cert.issuer),
    certificateFingerprint: cert.fingerprint,
    notBefore: cert.notBefore.toISOString(),
    notAfter: cert.notAfter.toISOString(),
  };
}

/** Primary signature plus any nested ones. */
function collectSignatures(blob: Buffer): Array<{ sd: SignedData; nested: boolean }> {
  const primary = parseSignedData(blob);
  const out = [{ sd: primary, nested: false }];
  for (const si of primary.signerInfos) {
    for (const nested of si.unsignedAttrs.get(CMS_OID.SPC_NESTED_SIGNATURE) ?? []) {
      if (out.length >= MAX_SIGNATURES) {
        break;
      }
      out.push({ sd: parseSignedData(Buffer.from(raw(nested))), nested: true });
    }
  }
  return out;
}

/** Digest algorithm + expected PE digest from SpcIndirectDataContent. */
function spcDigest(sd: SignedData): { alg: string; digest: Buffer } {
  if (sd.eContentType !== CMS_OID.SPC_INDIRECT_DATA) {
    throw new Error(`Not an Authenticode signature (content type ${sd.eContentType})`);
  }
  // SpcIndirectDataContent ::= SEQUENCE { data SpcAttributeTypeAndOptionalValue, messageDigest DigestInfo }
  const dataType = readOid(child(child(sd.eContent, 0), 0));
  if (dataType !== CMS_OID.SPC_PE_IMAGE_DATA) {
    throw new Error(`Signature is not for a PE image (${dataType})`);
  }
  const digestInfo = child(sd.eContent, 1);
  const alg = digestAlgorithmName(child(digestInfo, 0));
  return { alg, digest: Buffer.from(content(child(digestInfo, 1))) };
}

function evaluate(
  sd: SignedData,
  nested: boolean,
  digests: Map<string, Buffer>,
  roots: RootStore,
  now: Date
): Evaluated {
  const check: SignatureCheck = {
    digestAlgorithm: null,
    nested,
    intact: false,
    signer: null,
    chain: [],
    trustedRoot: null,
    signingTime: null,
    timestampAuthority: null,
    validAtSigningTime: false,
    problems: [],
  };
  try {
    const { alg, digest } = spcDigest(sd);
    check.digestAlgorithm = alg;
    if (sd.signerInfos.length !== 1) {
      throw new Error('Authenticode signatures must have exactly one signer');
    }
    const si = sd.signerInfos[0];
    const fileDigest = digests.get(alg);
    if (!fileDigest || !fileDigest.equals(digest)) {
      check.problems.push('File contents do not match the signed digest');
    }
    // Authenticode quirk: messageDigest covers the contents of SpcIndirectDataContent, not its tag/length.
    const signer = verifySignerInfo(si, sd.certificates, Buffer.from(content(sd.eContent)), CMS_OID.SPC_INDIRECT_DATA);
    check.signer = summarize(signer);
    check.intact = check.problems.length === 0;

    if (!signer.eku.includes(OID.EKU_CODE_SIGNING)) {
      check.problems.push('Signer certificate lacks the code-signing EKU');
    }
    if (!STRONG_DIGESTS.has(alg) || !STRONG_DIGESTS.has(si.digestAlgorithm)) {
      check.problems.push(`Weak digest algorithm (${alg}/${si.digestAlgorithm})`);
    }

    const { chain, anchor } = buildChain(signer, sd.certificates, roots.codeSigning);
    check.chain = chain.map((c) => formatName(c.subject));
    if (anchor) {
      check.trustedRoot = { name: formatName(anchor.subject), fingerprint: anchor.fingerprint };
    } else {
      check.problems.push('Certificate chain does not reach a bundled code-signing root');
    }

    const ts = verifyTimestamp(si, sd.certificates, roots.timestamping);
    if (ts?.problem) {
      check.problems.push(`Timestamp ignored: ${ts.problem}`);
    }
    const signingTime = ts?.time ?? now;
    check.signingTime = ts?.time?.toISOString() ?? null;
    check.timestampAuthority = ts?.time ? ts.authority : null;
    check.validAtSigningTime = chain.every((c) => isValidAt(c, signingTime));
    if (!check.validAtSigningTime) {
      check.problems.push(
        ts?.time
          ? 'Certificate chain was not valid at the timestamped signing time'
          : 'Certificate chain is not valid now and there is no valid timestamp'
      );
    }

    const good =
      check.intact &&
      check.trustedRoot !== null &&
      check.validAtSigningTime &&
      signer.eku.includes(OID.EKU_CODE_SIGNING) &&
      STRONG_DIGESTS.has(alg) &&
      STRONG_DIGESTS.has(si.digestAlgorithm);

    return {
      check,
      good,
      identity: {
        organization: check.signer.organization,
        country: check.signer.country,
        ekus: signer.eku,
        rootFingerprint: anchor?.fingerprint ?? null,
      },
    };
  } catch (err) {
    check.intact = false;
    check.problems.push((err as Error).message);
    return { check, good: false, identity: null };
  }
}

export function result(
  status: SignatureStatus,
  reason: string | null,
  now: Date,
  extra: Partial<SignatureVerificationResult> = {}
): SignatureVerificationResult {
  return {
    status,
    reason,
    signer: null,
    signingTime: null,
    matchedSignerIndex: null,
    signatures: [],
    verifiedAt: now.toISOString(),
    ...extra,
  };
}

/** Status for a file none of whose signatures is good, judged by the primary signature. */
function failureStatus(primary: SignatureCheck): SignatureStatus {
  if (!primary.intact) {
    return 'invalid';
  }
  if (!primary.trustedRoot) {
    return 'untrusted';
  }
  if (!primary.validAtSigningTime) {
    return 'expired';
  }
  return 'weak';
}

/** Throws only SourceReadError, when the file could not be read. */
export async function verifyPeSignature(
  file: ByteSource,
  options: VerifyOptions = {}
): Promise<SignatureVerificationResult> {
  const src = guardedSource(file);
  const now = options.now ?? new Date();
  const roots = options.roots ?? defaultRootStore();
  const pins = options.trustedSigners ?? [];

  let layout: PeLayout | null;
  let blob: Buffer | null;
  try {
    layout = await readPeLayout(src);
    if (!layout) {
      return result('not_pe', 'Not a PE executable', now);
    }
    blob = await readSignatureBlob(src, layout);
  } catch (err) {
    if (err instanceof SourceReadError) {
      throw err;
    }
    return result('malformed', (err as Error).message, now);
  }
  if (!blob) {
    return result('unsigned', 'No Authenticode signature', now);
  }

  let signatures: Array<{ sd: SignedData; nested: boolean }>;
  try {
    signatures = collectSignatures(blob);
  } catch (err) {
    return result('malformed', `Unreadable signature: ${(err as Error).message}`, now);
  }

  const algorithms = new Set<string>();
  for (const { sd } of signatures) {
    try {
      algorithms.add(spcDigest(sd).alg);
    } catch {
      // reported per signature by evaluate()
    }
  }
  let digests: Map<string, Buffer>;
  try {
    digests = await computeAuthenticodeDigests(src, layout, algorithms);
  } catch (err) {
    if (err instanceof SourceReadError) {
      throw err;
    }
    return result('malformed', (err as Error).message, now);
  }

  const evaluated = signatures.map(({ sd, nested }) => evaluate(sd, nested, digests, roots, now));
  const checks = evaluated.map((e) => e.check);
  const good = evaluated.filter((e) => e.good);

  if (good.length === 0) {
    const primary = evaluated[0].check;
    return result(failureStatus(primary), primary.problems.join('; ') || null, now, {
      signer: primary.signer,
      signingTime: primary.signingTime,
      signatures: checks,
    });
  }

  if (pins.length === 0) {
    return result('valid', null, now, {
      signer: good[0].check.signer,
      signingTime: good[0].check.signingTime,
      signatures: checks,
    });
  }

  for (const e of good) {
    const idx = e.identity ? findMatchingSigner(e.identity, pins) : -1;
    if (idx >= 0) {
      return result('valid', null, now, {
        signer: e.check.signer,
        signingTime: e.check.signingTime,
        matchedSignerIndex: idx,
        signatures: checks,
      });
    }
  }
  const orgs = good.map((e) => e.check.signer?.organization ?? '(no organisation)').join(', ');
  return result('signer_mismatch', `Signed by ${orgs}, which is not a trusted signer`, now, {
    signer: good[0].check.signer,
    signingTime: good[0].check.signingTime,
    signatures: checks,
  });
}
