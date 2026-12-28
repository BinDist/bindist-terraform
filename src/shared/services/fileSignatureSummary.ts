/**
 * What the API tells callers about a file's background signature check.
 *
 * Admins get every outcome. Other callers only learn who signed a file that
 * passed: a failed check is for the publisher to look at first.
 */

import type { ApplicationFile } from '../types/entities.js';
import type { SignatureStatus } from './signatureVerification/index.js';

/**
 * Outcome of the background signature check of a file
 */
export interface ApplicationFileSignature {
  status: SignatureStatus | 'pending' | 'missing';
  /** Organisations that signed the file, or the executables in an archive. */
  signedBy: string[];
  certificateAuthority?: string;
  signingTime?: string;
  /** Admins only, like everything below. */
  reason?: string;
  verifiedAt?: string;
  /** Archives: every executable in it. */
  entries?: { name: string; status: SignatureStatus; signedBy: string | null; reason: string | null }[];
}

/** After this long without a result the check is not coming: the file predates it, or it kept failing. */
const PENDING_WINDOW_MS = 60 * 60 * 1000;

type FileCheck = Pick<ApplicationFile, 'signature' | 'checksumVerified' | 'createdAt'>;

export interface SignatureFields {
  /** Absent when there is nothing to report to this caller. */
  signature?: ApplicationFileSignature;
  /** Admins only; null when the checksum given at upload is in an unknown format. */
  checksumVerified?: boolean | null;
}

/** "CN=Some Root, O=Some CA, C=BE" -> "Some Root" */
function commonName(subject: string): string {
  return /^CN=([^,]+)/.exec(subject)?.[1] ?? subject;
}

export function summarizeFileSignature(file: FileCheck, isAdmin: boolean, now = Date.now()): SignatureFields {
  const stored = file.signature;
  if (!stored) {
    // Without a queue nothing is ever checked, so nothing is pending either.
    const pending =
      isAdmin &&
      Boolean(process.env.SIGNATURE_CHECK_QUEUE_URL) &&
      now - Date.parse(file.createdAt) < PENDING_WINDOW_MS;
    return pending ? { signature: { status: 'pending', signedBy: [] } } : {};
  }
  if (stored.status === 'missing') {
    return isAdmin
      ? { signature: { status: 'missing', reason: stored.reason, signedBy: [] }, checksumVerified: false }
      : {};
  }

  const valid = stored.status === 'valid';
  if (!isAdmin && (!valid || file.checksumVerified === false)) {
    return {};
  }

  // An archive can hold files from several signers; `signer` is only the first.
  const names = stored.entries
    ? stored.entries.map((e) => e.organization)
    : [stored.signer?.organization ?? stored.signer?.commonName];
  const deciding = stored.signatures.find(
    (s) => s.signer?.certificateFingerprint === stored.signer?.certificateFingerprint
  );
  const summary: ApplicationFileSignature = {
    status: stored.status,
    signedBy: [...new Set(names.filter((n): n is string => Boolean(n)))],
    ...(!stored.entries && deciding?.trustedRoot ? { certificateAuthority: commonName(deciding.trustedRoot.name) } : {}),
    ...(!stored.entries && stored.signingTime ? { signingTime: stored.signingTime } : {}),
  };
  if (!isAdmin) {
    return { signature: summary };
  }
  return {
    signature: {
      ...summary,
      ...(stored.reason ? { reason: stored.reason } : {}),
      verifiedAt: stored.verifiedAt,
      ...(stored.entries
        ? {
            entries: stored.entries.map((e) => ({
              name: e.name,
              status: e.status,
              signedBy: e.organization,
              reason: e.reason,
            })),
          }
        : {}),
    },
    checksumVerified: file.checksumVerified ?? null,
  };
}
