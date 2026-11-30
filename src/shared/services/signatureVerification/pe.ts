/**
 * PE (Portable Executable) layout and Authenticode digest.
 *
 * The Authenticode digest covers the whole file except:
 *   - the 4-byte CheckSum field of the optional header,
 *   - the 8-byte Certificate Table entry of the data directory,
 *   - the certificate table itself (where the signature lives).
 *
 * Reads go through a ByteSource so the same code works on an in-memory buffer
 * or on ranged S3 reads without holding the whole file in memory.
 */

import { createHash, Hash } from 'crypto';
import { readNode } from './der.js';

export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Buffer>;
}

export function bufferSource(buf: Buffer): ByteSource {
  return {
    size: buf.length,
    read: async (offset, length) => buf.subarray(offset, Math.min(offset + length, buf.length)),
  };
}

export class PeFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PeFormatError';
  }
}

export interface PeLayout {
  is64: boolean;
  checksumOffset: number;
  certDirOffset: number;
  /** File offset of the certificate table (0 when unsigned). */
  certTableOffset: number;
  certTableSize: number;
}

const MAX_E_LFANEW = 1024 * 1024;
const MAX_CERT_TABLE = 4 * 1024 * 1024;
const WIN_CERT_TYPE_PKCS_SIGNED_DATA = 0x0002;
const DIGEST_CHUNK = 8 * 1024 * 1024;

async function readExact(src: ByteSource, offset: number, length: number): Promise<Buffer> {
  if (offset < 0 || offset + length > src.size) {
    throw new PeFormatError('Read beyond end of file');
  }
  const b = await src.read(offset, length);
  if (b.length !== length) {
    throw new PeFormatError('Short read');
  }
  return b;
}

/** Returns null when the file is not a PE image at all. */
export async function readPeLayout(src: ByteSource): Promise<PeLayout | null> {
  if (src.size < 64) {
    return null;
  }
  const dos = await readExact(src, 0, 64);
  if (dos[0] !== 0x4d || dos[1] !== 0x5a) {
    return null; // no "MZ"
  }
  const peOffset = dos.readUInt32LE(0x3c);
  if (peOffset > MAX_E_LFANEW || peOffset + 24 > src.size) {
    return null; // DOS executable or junk, not PE
  }
  // PE signature (4) + COFF header (20) + optional header (up to 240 for PE32+ with 16 dirs)
  const hdrLen = Math.min(24 + 240, src.size - peOffset);
  const hdr = await readExact(src, peOffset, hdrLen);
  if (hdr.readUInt32LE(0) !== 0x00004550) {
    return null; // no "PE\0\0"
  }
  const sizeOfOptionalHeader = hdr.readUInt16LE(20);
  const opt = 24;
  if (hdrLen < opt + 2) {
    throw new PeFormatError('Truncated optional header');
  }
  const magic = hdr.readUInt16LE(opt);
  let is64: boolean;
  switch (magic) {
    case 0x10b:
      is64 = false;
      break;
    case 0x20b:
      is64 = true;
      break;
    default:
      throw new PeFormatError(`Unknown optional header magic 0x${magic.toString(16)}`);
  }
  const numberOfRvaAndSizesAt = opt + (is64 ? 108 : 92);
  const dataDirs = opt + (is64 ? 112 : 96);
  const certEntry = dataDirs + 4 * 8;
  if (hdrLen < certEntry + 8 || sizeOfOptionalHeader < certEntry + 8 - opt) {
    throw new PeFormatError('Optional header too small for a certificate table entry');
  }
  if (hdr.readUInt32LE(numberOfRvaAndSizesAt) < 5) {
    throw new PeFormatError('Data directory has no certificate table entry');
  }
  const certTableOffset = hdr.readUInt32LE(certEntry);
  const certTableSize = hdr.readUInt32LE(certEntry + 4);

  const layout: PeLayout = {
    is64,
    checksumOffset: peOffset + opt + 64,
    certDirOffset: peOffset + certEntry,
    certTableOffset,
    certTableSize,
  };

  if (certTableOffset === 0 && certTableSize === 0) {
    return layout;
  }
  if (certTableOffset === 0 || certTableSize < 8) {
    throw new PeFormatError('Inconsistent certificate table entry');
  }
  if (certTableSize > MAX_CERT_TABLE) {
    throw new PeFormatError('Certificate table is implausibly large');
  }
  if (certTableOffset < layout.certDirOffset + 8 || certTableOffset + certTableSize > src.size) {
    throw new PeFormatError('Certificate table lies outside the file');
  }
  return layout;
}

/** Extract the PKCS#7 blob from the first PKCS_SIGNED_DATA WIN_CERTIFICATE entry. */
export async function readSignatureBlob(src: ByteSource, layout: PeLayout): Promise<Buffer | null> {
  if (layout.certTableSize === 0) {
    return null;
  }
  const table = await readExact(src, layout.certTableOffset, layout.certTableSize);
  let off = 0;
  while (off + 8 <= table.length) {
    const length = table.readUInt32LE(off);
    const certType = table.readUInt16LE(off + 6);
    if (length < 8 || off + length > table.length) {
      throw new PeFormatError('Malformed WIN_CERTIFICATE entry');
    }
    if (certType === WIN_CERT_TYPE_PKCS_SIGNED_DATA) {
      // bCertificate is zero-padded to an 8-byte boundary; cut it to the DER element itself.
      const body = table.subarray(off + 8, off + length);
      const der = readNode(body, 0, body.length);
      const padding = body.subarray(der.end);
      if (padding.length > 7 || padding.some((b) => b !== 0)) {
        throw new PeFormatError('Unexpected data after the signature');
      }
      return Buffer.from(body.subarray(0, der.end));
    }
    off += (length + 7) & ~7; // entries are 8-byte aligned
  }
  return null;
}

const NODE_HASH: Record<string, string> = {
  sha1: 'sha1',
  sha256: 'sha256',
  sha384: 'sha384',
  sha512: 'sha512',
};

/** Compute the Authenticode digest for several algorithms in one pass over the file. */
export async function computeAuthenticodeDigests(
  src: ByteSource,
  layout: PeLayout,
  algorithms: Iterable<string>
): Promise<Map<string, Buffer>> {
  const hashers = new Map<string, Hash>();
  for (const alg of algorithms) {
    const nodeName = NODE_HASH[alg];
    if (!nodeName) {
      throw new PeFormatError(`Unsupported digest algorithm ${alg}`);
    }
    hashers.set(alg, createHash(nodeName));
  }

  const tableEnd = layout.certTableOffset + layout.certTableSize;
  const ranges: Array<[number, number]> = [
    [0, layout.checksumOffset],
    [layout.checksumOffset + 4, layout.certDirOffset],
    [layout.certDirOffset + 8, layout.certTableSize ? layout.certTableOffset : src.size],
  ];
  if (layout.certTableSize && tableEnd < src.size) {
    ranges.push([tableEnd, src.size]);
  }

  for (const [start, end] of ranges) {
    for (let pos = start; pos < end; pos += DIGEST_CHUNK) {
      const chunk = await readExact(src, pos, Math.min(DIGEST_CHUNK, end - pos));
      for (const h of hashers.values()) {
        h.update(chunk);
      }
    }
  }

  const out = new Map<string, Buffer>();
  for (const [alg, h] of hashers) {
    out.set(alg, h.digest());
  }
  return out;
}
