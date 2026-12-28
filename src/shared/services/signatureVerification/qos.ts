/**
 * QOS package signatures.
 *
 * A version holds NAME-VERSION.tar.gz, manifest.json and manifest.sig. The
 * signature covers the manifest, and the manifest holds the archive's size and
 * SHA-256, so an archive is only as good as all three together.
 *
 * manifest.sig is a table with the BLAKE2b-256 of every 4096-byte block of the
 * manifest, followed by a 96-byte little-endian trailer:
 *   0 "QOS-SIGN" | 8 version | 12 manifest size | 16 block size
 *   20 permissions | 24 key id (8) | 32 signature (64)
 * The signature is Ed25519 with BLAKE2b-512 in place of SHA-512 (Monocypher's
 * crypto_eddsa), so standard Ed25519 implementations reject it. It signs the
 * BLAKE2b-512 of the trailer's first 32 bytes and the table.
 *
 * There are no certificates: a key is trusted because the tenant listed it.
 */

import { eddsa } from '@noble/curves/abstract/edwards.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { blake2b } from '@noble/hashes/blake2.js';

export const QOS_MANIFEST = 'manifest.json';
export const QOS_SIGNATURE = 'manifest.sig';
/** Real manifests are under 1 MB; this only bounds memory use. */
export const QOS_MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

const BLOCK_BYTES = 4096;
const HASH_BYTES = 32;
const TRAILER_BYTES = 96;
const SIGNED_TRAILER_BYTES = 32;
const KNOWN_PERMISSIONS = 1; // bit 0: may write code (JIT)

export type QosStatus =
  | 'valid'
  | 'unsigned'
  | 'invalid'
  | 'malformed'
  /** Signed with a key the tenant did not list. */
  | 'signer_mismatch'
  /** Validly signed, but for another application or version. */
  | 'wrong_package'
  /** Nothing to report for this file itself, e.g. the manifest of a package. */
  | 'not_pe';

export interface QosKey {
  /** 64 hex digits. */
  publicKey: string;
  label: string;
}

export interface QosResult {
  type: 'qos';
  status: QosStatus;
  reason: string | null;
  /** The name the tenant gave the key. */
  signedBy: string | null;
  keyId: string | null;
  verifiedAt: string;
  /** Files of the package were not there yet; adding them starts a new check. */
  incomplete?: true;
}

export interface QosPackage {
  applicationId: string;
  version: string;
  archive: { name: string; size: number; sha256: string };
  manifest: Buffer;
  signature: Buffer;
}

const b2 = (data: Uint8Array, dkLen: number): Buffer => Buffer.from(blake2b(data, { dkLen }));

const hash512 = Object.assign((data: Uint8Array) => blake2b(data, { dkLen: 64 }), {
  outputLen: 64,
  blockLen: 128,
  create: () => blake2b.create({ dkLen: 64 }),
});

const qosEddsa = eddsa(ed25519.Point, hash512 as unknown as Parameters<typeof eddsa>[1], {
  // Only used for signing, but the library asks for it.
  adjustScalarBytes: (secret) => {
    const bytes = Uint8Array.from(secret);
    bytes[0] &= 248;
    bytes[31] &= 127;
    bytes[31] |= 64;
    return bytes;
  },
});

/** Files that need a QOS signature once a tenant lists a QOS key. */
export function needsQosSignature(fileName: string): boolean {
  return isQosArchive(fileName) || fileName === QOS_SIGNATURE;
}

export function isQosArchive(fileName: string): boolean {
  return /\.(tar\.gz|tgz)$/i.test(fileName);
}

/** Rejects text that is not a key, and the few keys for which anyone can make signatures. */
export function isUsableQosKey(publicKey: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(publicKey)) {
    return false;
  }
  try {
    return !ed25519.Point.fromHex(publicKey).isSmallOrder();
  } catch {
    return false;
  }
}

function keyId(publicKey: string): string {
  return b2(Buffer.from(publicKey, 'hex'), 8).toString('hex');
}

export function verifyQosPackage(pkg: QosPackage, keys: QosKey[], now = new Date()): QosResult {
  let id: string | null = null;
  let signedBy: string | null = null;
  const done = (status: QosStatus, reason: string | null = null): QosResult => ({
    type: 'qos',
    status,
    reason,
    signedBy,
    keyId: id,
    verifiedAt: now.toISOString(),
  });

  const { manifest, signature } = pkg;
  const tableBytes = HASH_BYTES * Math.ceil(manifest.length / BLOCK_BYTES);
  if (signature.length !== tableBytes + TRAILER_BYTES) {
    return done('malformed', `${QOS_SIGNATURE} does not have the right size for ${QOS_MANIFEST}`);
  }
  const table = signature.subarray(0, tableBytes);
  const trailer = signature.subarray(tableBytes);
  if (
    trailer.toString('latin1', 0, 8) !== 'QOS-SIGN' ||
    trailer.readUInt32LE(8) !== 1 ||
    trailer.readUInt32LE(12) !== manifest.length ||
    trailer.readUInt32LE(16) !== BLOCK_BYTES ||
    (trailer.readUInt32LE(20) & ~KNOWN_PERMISSIONS) !== 0
  ) {
    return done('malformed', `${QOS_SIGNATURE} is not a QOS signature of this kind`);
  }

  id = trailer.toString('hex', 24, 32);
  const key = keys.find((k) => keyId(k.publicKey) === id);
  if (!key) {
    return done('signer_mismatch', `Signed with key ${id}, which is not one of your QOS keys`);
  }
  signedBy = key.label;

  const digest = b2(Buffer.concat([trailer.subarray(0, SIGNED_TRAILER_BYTES), table]), 64);
  let signed = false;
  try {
    signed = qosEddsa.verify(trailer.subarray(32), digest, Buffer.from(key.publicKey, 'hex'));
  } catch {
    // Not a possible signature: the same as a wrong one.
  }
  if (!signed) {
    return done('invalid', 'The signature does not match the key');
  }
  for (let i = 0; i * BLOCK_BYTES < manifest.length; i++) {
    const block = manifest.subarray(i * BLOCK_BYTES, (i + 1) * BLOCK_BYTES);
    if (!b2(block, HASH_BYTES).equals(table.subarray(i * HASH_BYTES, (i + 1) * HASH_BYTES))) {
      return done('invalid', `${QOS_MANIFEST} was changed after signing`);
    }
  }

  // From here on the manifest is what the key's owner signed.
  let content: { name?: unknown; version?: unknown; archive?: { name?: unknown; size?: unknown; sha256?: unknown } };
  try {
    content = JSON.parse(manifest.toString('utf8')) as typeof content;
  } catch {
    return done('malformed', `${QOS_MANIFEST} is not JSON`);
  }
  const { name, version, archive } = content ?? {};
  if (typeof name !== 'string' || !name || typeof version !== 'string' || typeof archive?.sha256 !== 'string') {
    return done('malformed', `${QOS_MANIFEST} has no name, version or archive checksum`);
  }
  if (
    archive.name !== pkg.archive.name ||
    archive.size !== pkg.archive.size ||
    archive.sha256.toLowerCase() !== pkg.archive.sha256.toLowerCase()
  ) {
    return done('invalid', `${pkg.archive.name} is not the archive that was signed`);
  }
  if (version !== pkg.version) {
    return done('wrong_package', `Signed as version ${version}, uploaded as ${pkg.version}`);
  }
  if (pkg.applicationId !== name && !pkg.applicationId.endsWith(`-${name}`)) {
    return done('wrong_package', `Signed as package ${name}, uploaded to ${pkg.applicationId}`);
  }
  return done('valid');
}
