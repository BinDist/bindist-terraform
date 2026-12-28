/**
 * Signatures made with `cosign sign-blob --key`, for files of any kind.
 *
 * The signature of FILE is in FILE.sigstore.json, a "bundle". Instead of every
 * file, a publisher can sign one checksum file that lists the others.
 *
 * A bundle is untrusted input: only its signature is used, and the hint about
 * which key made it. The algorithm comes from the key the tenant listed and the
 * digest from the file itself. Certificates (keyless signing), attestations and
 * formats from before cosign v3 are not supported.
 *
 * The signature covers the bytes of the file and nothing else. It cannot tell
 * that an old signed file is uploaded as a new version.
 */

import { constants, createHash, createPublicKey, KeyObject, publicDecrypt } from 'crypto';
import { p256, p384 } from '@noble/curves/nist.js';

export const COSIGN_BUNDLE_SUFFIX = '.sigstore.json';
/** For bundles and checksum files; real ones are a few kB. */
export const COSIGN_MAX_FILE_BYTES = 1024 * 1024;

export type CosignStatus =
  | 'valid'
  | 'unsigned'
  | 'invalid'
  | 'malformed'
  /** Not signed with a key the tenant listed. */
  | 'signer_mismatch'
  /** Nothing to report for this file itself: the bundle of another file. */
  | 'not_pe';

export interface CosignKey {
  /** SubjectPublicKeyInfo (DER) in base64: a PEM file without its first and last line. */
  publicKey: string;
  label: string;
}

export interface CosignVerdict {
  status: CosignStatus;
  reason: string | null;
  /** The name the tenant gave the key. */
  signedBy: string | null;
  /** The bundle or checksum file that decided. */
  coveredBy: string | null;
}

export interface CosignResult extends CosignVerdict {
  type: 'cosign';
  verifiedAt: string;
  /** A signature may still be uploaded; adding it starts a new check. */
  incomplete?: true;
  /** Outcome of the Authenticode check, which had not made the file pass. */
  authenticode: { status: string; reason: string | null };
}

export interface FileDigests {
  sha256: string;
  sha384: string;
}

/** content is null when the file is missing from storage or too large. */
export interface SmallFile {
  name: string;
  content: Buffer | null;
}

export interface CosignEvidence {
  /** Files in the version with this file's name, itself included. */
  copies: number;
  bundles: SmallFile[];
  /** The version's other checksum files, each with its own bundles. */
  checksumFiles: (SmallFile & { bundles: SmallFile[] })[];
}

const RSA_BITS = [2048, 3072, 4096];
/** DER sizes of keys with an uncompressed point, the only form cosign writes. */
const EC_CURVES: Record<string, { curve: typeof p256; derBytes: number; hash: keyof FileDigests }> = {
  prime256v1: { curve: p256, derBytes: 91, hash: 'sha256' },
  secp384r1: { curve: p384, derBytes: 120, hash: 'sha384' },
};
/** What precedes the SHA-256 in an RSA PKCS #1 v1.5 signature. */
const SHA256_DIGEST_INFO = Buffer.from('3031300d060960864801650304020105000420', 'hex');

function loadKey(publicKey: string): KeyObject {
  return createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
}

/**
 * The stored form of a key given as PEM (cosign.pub) or as that same form; null
 * when it is something else. Private keys and certificates are refused, although
 * Node would derive a public key from them.
 */
export function normalizeCosignKey(text: string): string | null {
  const pem = /^\s*-----BEGIN PUBLIC KEY-----([\sA-Za-z0-9+/=]+)-----END PUBLIC KEY-----\s*$/.exec(text);
  const base64 = (pem?.[1] ?? text).replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    return null;
  }
  try {
    const key = loadKey(base64);
    const der = key.export({ format: 'der', type: 'spki' });
    const details = key.asymmetricKeyDetails;
    switch (key.asymmetricKeyType) {
      case 'ec':
        return EC_CURVES[details?.namedCurve ?? '']?.derBytes === der.length ? der.toString('base64') : null;
      case 'rsa':
        return RSA_BITS.includes(details?.modulusLength ?? 0) && details?.publicExponent === 65537n
          ? der.toString('base64')
          : null;
      default: // Ed25519 signs the whole file instead of a hash, which does not fit in memory
        return null;
    }
  } catch {
    return null;
  }
}

function hasSigned(publicKey: string, digests: FileDigests, signature: Buffer): boolean {
  try {
    const key = loadKey(publicKey);
    if (key.asymmetricKeyType === 'rsa') {
      const signed = publicDecrypt({ key, padding: constants.RSA_PKCS1_PADDING }, signature);
      return signed.equals(Buffer.concat([SHA256_DIGEST_INFO, Buffer.from(digests.sha256, 'hex')]));
    }
    const { curve, hash } = EC_CURVES[key.asymmetricKeyDetails!.namedCurve!];
    const { x, y } = key.export({ format: 'jwk' });
    const point = Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
    // Cosign does not normalise signatures to a low S.
    return curve.verify(signature, Buffer.from(digests[hash], 'hex'), point, { prehash: false, lowS: false, format: 'der' });
  } catch {
    return false; // not a possible signature for this key
  }
}

function digestsOf(content: Buffer): FileDigests {
  return {
    sha256: createHash('sha256').update(content).digest('hex'),
    sha384: createHash('sha384').update(content).digest('hex'),
  };
}

interface Bundle {
  signature: Buffer;
  hint: string | null;
}

type Failure = Pick<CosignVerdict, 'reason'> & { status: Exclude<CosignStatus, 'valid' | 'not_pe'> };
const failed = (status: Failure['status'], reason: string): Failure => ({ status, reason });

function readBundle({ name, content }: SmallFile): Bundle | Failure {
  if (!content) {
    return failed('malformed', `${name} is missing from storage or too large`);
  }
  let bundle: {
    mediaType?: unknown;
    dsseEnvelope?: unknown;
    messageSignature?: { signature?: unknown };
    verificationMaterial?: { publicKey?: { hint?: unknown } } & Record<string, unknown>;
  } | null;
  try {
    bundle = JSON.parse(content.toString('utf8')) as typeof bundle;
  } catch {
    return failed('malformed', `${name} is not JSON`);
  }
  if (bundle?.mediaType !== 'application/vnd.dev.sigstore.bundle.v0.3+json') {
    return failed('malformed', `${name} is not a cosign v3 bundle. Sign with cosign v3 and --bundle`);
  }
  if (bundle.dsseEnvelope) {
    return failed('malformed', `${name} is an attestation, which is not supported`);
  }
  const material = bundle.verificationMaterial;
  if (material?.certificate || material?.x509CertificateChain) {
    return failed('signer_mismatch', `${name} was made without a key (keyless), which is not supported`);
  }
  const signature = bundle.messageSignature?.signature;
  if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) {
    return failed('malformed', `${name} has no signature`);
  }
  const hint = material?.publicKey?.hint;
  return { signature: Buffer.from(signature, 'base64'), hint: typeof hint === 'string' ? hint : null };
}

function verifyWithBundle(digests: FileDigests, bundles: SmallFile[], keys: CosignKey[]): CosignKey | Failure {
  if (bundles.length > 1) {
    return failed('malformed', `The version has more than one ${bundles[0].name}`);
  }
  const bundle = readBundle(bundles[0]);
  if ('status' in bundle) {
    return bundle;
  }
  const signer = keys.find((k) => hasSigned(k.publicKey, digests, bundle.signature));
  if (signer) {
    return signer;
  }
  // The hint is not signed, so it only decides how the failure is described.
  const claimed = keys.find(
    (k) => createHash('sha256').update(Buffer.from(k.publicKey, 'base64')).digest('base64') === bundle.hint
  );
  return claimed
    ? failed('invalid', `The signature in ${bundles[0].name}, made with "${claimed.label}", is not for this file`)
    : failed('signer_mismatch', `${bundles[0].name} was not made with one of your cosign keys`);
}

export function isCosignBundle(fileName: string): boolean {
  return fileName.length > COSIGN_BUNDLE_SUFFIX.length && fileName.endsWith(COSIGN_BUNDLE_SUFFIX);
}

/** The usual names: SHA256SUMS, checksums.txt and app_1.2.0_checksums.txt. */
export function isChecksumFile(fileName: string): boolean {
  return /^(sha256sums(\.txt)?|(.+[_-])?checksums\.txt)$/i.test(fileName);
}

/** Lines of `sha256sum`: digest, a space, a space or asterisk, name. null when anything else is in it. */
export function readChecksumFile(content: Buffer): Map<string, string> | null {
  const listed = new Map<string, string>();
  for (const line of content.toString('utf8').split(/\r?\n/)) {
    if (line === '') continue;
    const [, digest, name] = /^([0-9a-f]{64}) [ *]([^/\\]+)$/i.exec(line) ?? [];
    if (!digest || listed.has(name)) {
      return null;
    }
    listed.set(name, digest.toLowerCase());
  }
  return listed;
}

/** Judges one file; one good signature from a listed key is enough. */
export function verifyCosignFile(
  file: { name: string; digests: FileDigests },
  evidence: CosignEvidence,
  keys: CosignKey[]
): CosignVerdict {
  const { name, digests } = file;
  if (evidence.copies > 1) {
    return { ...failed('malformed', `The version has more than one ${name}`), signedBy: null, coveredBy: null };
  }

  const failures: CosignVerdict[] = [];
  if (evidence.bundles.length > 0) {
    const coveredBy = evidence.bundles[0].name;
    const signer = verifyWithBundle(digests, evidence.bundles, keys);
    if (!('status' in signer)) {
      return { status: 'valid', reason: null, signedBy: signer.label, coveredBy };
    }
    failures.push({ ...signer, signedBy: null, coveredBy });
  }

  for (const { name: coveredBy, content, bundles } of evidence.checksumFiles) {
    if (!content || bundles.length === 0) continue; // vouches for nothing; reported on the checksum file itself
    const signer = verifyWithBundle(digestsOf(content), bundles, keys);
    const listed = readChecksumFile(content);
    const fail = (failure: Failure) => failures.push({ ...failure, signedBy: null, coveredBy });
    if (!listed) {
      fail(failed('malformed', `${coveredBy} is not a list of SHA-256 checksums and file names`));
    } else if (!listed.has(name)) {
      continue;
    } else if ('status' in signer) {
      fail(failed(signer.status, `${coveredBy} did not pass: ${signer.reason}`));
    } else if (listed.get(name) !== digests.sha256) {
      fail(failed('invalid', `The file is not the one listed in ${coveredBy}`));
    } else {
      return { status: 'valid', reason: null, signedBy: signer.label, coveredBy };
    }
  }

  return (
    failures[0] ?? {
      ...failed('unsigned', `The version has no ${name}${COSIGN_BUNDLE_SUFFIX}, and no signed checksum file lists this file`),
      signedBy: null,
      coveredBy: null,
    }
  );
}

/** Judges a bundle itself. It is exempt from being signed, so it has to be a real one. */
export function verifyCosignBundleFile(bundle: SmallFile, hasTarget: boolean): CosignVerdict {
  const content = readBundle(bundle);
  const none = { signedBy: null, coveredBy: null };
  if ('status' in content && content.status === 'malformed') {
    return { ...content, ...none };
  }
  return hasTarget
    ? { status: 'not_pe', reason: null, ...none }
    : { ...failed('unsigned', 'The version does not have the file this signature is for'), ...none };
}
