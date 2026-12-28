/**
 * What the API tells callers about a file's background signature check.
 *
 * Admins get every outcome. Other callers only learn who signed a file that
 * passed: a failed check is for the publisher to look at first.
 */

import type { ApplicationFile } from '../types/entities.js';
import type { SignatureStatus } from './signatureVerification/index.js';
import { needsQosSignature, type QosStatus } from './signatureVerification/qos.js';

/**
 * Outcome of the background signature check of a file
 */
export interface ApplicationFileSignature {
  status: SignatureStatus | QosStatus | 'pending' | 'missing';
  /** Kind of signature; absent when the file has none to speak of. */
  type?: 'authenticode' | 'qos';
  /** Organisations that signed the file, or the executables in an archive. QOS: the tenant's name for the key. */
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

/** How long the other files of a QOS package may take before it counts as unsigned. */
const QOS_UPLOAD_WINDOW_MS = 2 * 60 * 1000;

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

  if ('type' in stored) {
    if (stored.incomplete && now - Date.parse(file.createdAt) < QOS_UPLOAD_WINDOW_MS) {
      return isAdmin ? { signature: { status: 'pending', signedBy: [] } } : {};
    }
    const summary: ApplicationFileSignature = {
      status: stored.status,
      ...(stored.status === 'not_pe' ? {} : { type: stored.type }),
      signedBy: stored.signedBy ? [stored.signedBy] : [],
    };
    return isAdmin
      ? {
          signature: { ...summary, ...(stored.reason ? { reason: stored.reason } : {}), verifiedAt: stored.verifiedAt },
          checksumVerified: file.checksumVerified ?? null,
        }
      : { signature: summary };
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
    ...(stored.status === 'not_pe' ? {} : { type: 'authenticode' as const }),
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

export interface SigningProblem {
  /** null when the version has no files on record. */
  fileName: string | null;
  problem:
    | Exclude<ApplicationFileSignature['status'], 'valid' | 'not_pe'>
    | 'not_checked'
    | 'checksum_mismatch'
    /** Checked before the trusted signers last changed. */
    | 'outdated'
    /** Changed in storage after the check. */
    | 'replaced';
}

/** The tenant's trusted signers, as far as judging earlier results needs them. */
export interface TrustedSignerState {
  /** When the list last changed (ISO 8601). */
  since: string;
  /** The list has a QOS key, so archives need a QOS signature. */
  hasQosKeys: boolean;
}

/** Reads what the gateway passes on; null when the tenant has no trusted signers. */
export function trustedSignerState(
  authorizer: { trustedSignersSince?: string; trustedSignerTypes?: string } | null | undefined
): TrustedSignerState | null {
  return authorizer?.trustedSignersSince
    ? {
        since: authorizer.trustedSignersSince,
        hasQosKeys: (authorizer.trustedSignerTypes ?? '').split(',').includes('qos'),
      }
    : null;
}

/**
 * What keeps a version from having fully passed the check against the tenant's
 * trusted signers; empty when it has. Files that need no signature pass.
 */
export function signingProblems(
  files: (FileCheck & Pick<ApplicationFile, 'fileName'>)[],
  signers: TrustedSignerState,
  now = Date.now()
): SigningProblem[] {
  if (files.length === 0) {
    return [{ fileName: null, problem: 'not_checked' }];
  }
  return files.flatMap((file) => {
    const problem = signingProblem(file, signers, now);
    return problem ? [{ fileName: file.fileName, problem }] : [];
  });
}

function signingProblem(
  file: FileCheck & Pick<ApplicationFile, 'fileName'>,
  signers: TrustedSignerState,
  now: number
): SigningProblem['problem'] | null {
  const { signature } = summarizeFileSignature(file, true, now);
  if (!signature) {
    return 'not_checked';
  }
  if (signature.status === 'pending' || signature.status === 'missing') {
    return signature.status;
  }
  if (file.checksumVerified === false) {
    return 'checksum_mismatch';
  }
  const isQosResult = Boolean(file.signature && 'type' in file.signature);
  if (isQosResult && !signers.hasQosKeys) {
    return null; // the tenant no longer uses QOS signatures
  }
  if (!isQosResult && signers.hasQosKeys && needsQosSignature(file.fileName)) {
    return 'outdated'; // checked before there was a QOS key
  }
  switch (signature.status) {
    case 'not_pe':
      return null;
    case 'valid':
      // Written so that an unreadable date counts as outdated.
      return Date.parse(signature.verifiedAt ?? '') >= Date.parse(signers.since) ? null : 'outdated';
    case 'unsigned':
    case 'invalid':
    case 'untrusted':
    case 'expired':
    case 'weak':
    case 'signer_mismatch':
    case 'unchecked':
    case 'malformed':
    case 'wrong_package':
      return signature.status;
    default:
      throw new Error(`Unknown signature status: ${signature.status as string}`);
  }
}
