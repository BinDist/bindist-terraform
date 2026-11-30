/**
 * Minimal, bounds-checked DER reader for Authenticode verification.
 *
 * Input is untrusted (it comes from uploaded binaries), so every length is
 * checked against its container and anything outside the small DER subset
 * Authenticode uses is rejected rather than guessed at.
 */

export class DerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DerError';
  }
}

export const TAG = {
  INTEGER: 0x02,
  BIT_STRING: 0x03,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  UTF8_STRING: 0x0c,
  PRINTABLE_STRING: 0x13,
  TELETEX_STRING: 0x14,
  IA5_STRING: 0x16,
  UTC_TIME: 0x17,
  GENERALIZED_TIME: 0x18,
  UNIVERSAL_STRING: 0x1c,
  BMP_STRING: 0x1e,
  SEQUENCE: 0x30,
  SET: 0x31,
  CTX_0: 0xa0,
  CTX_1: 0xa1,
  CTX_3: 0xa3,
  CTX_0_PRIMITIVE: 0x80,
} as const;

export interface DerNode {
  readonly buf: Buffer;
  readonly tag: number;
  /** Offset of the tag byte. */
  readonly start: number;
  /** Offset of the first content byte. */
  readonly headerEnd: number;
  /** Offset just past the last content byte. */
  readonly end: number;
}

export function readNode(buf: Buffer, offset = 0, limit = buf.length): DerNode {
  if (offset < 0 || offset + 2 > limit) {
    throw new DerError('Truncated DER element');
  }
  const tag = buf[offset];
  if ((tag & 0x1f) === 0x1f) {
    throw new DerError('High-tag-number form is not supported');
  }
  let p = offset + 1;
  let length = buf[p++];
  if (length & 0x80) {
    const n = length & 0x7f;
    if (n === 0) {
      throw new DerError('Indefinite length is not valid DER');
    }
    if (n > 4) {
      throw new DerError('DER length too large');
    }
    if (p + n > limit) {
      throw new DerError('Truncated DER length');
    }
    length = 0;
    for (let i = 0; i < n; i++) {
      length = length * 256 + buf[p++];
    }
  }
  const end = p + length;
  if (end > limit) {
    throw new DerError('DER element exceeds its container');
  }
  return { buf, tag, start: offset, headerEnd: p, end };
}

/** Parse a buffer that must contain exactly one top-level element. */
export function parseDer(buf: Buffer): DerNode {
  const node = readNode(buf, 0, buf.length);
  if (node.end !== buf.length) {
    throw new DerError('Trailing data after DER element');
  }
  return node;
}

export function content(node: DerNode): Buffer {
  return node.buf.subarray(node.headerEnd, node.end);
}

export function raw(node: DerNode): Buffer {
  return node.buf.subarray(node.start, node.end);
}

export function children(node: DerNode): DerNode[] {
  if (!(node.tag & 0x20)) {
    throw new DerError(`Element with tag 0x${node.tag.toString(16)} is not constructed`);
  }
  const out: DerNode[] = [];
  let off = node.headerEnd;
  while (off < node.end) {
    const c = readNode(node.buf, off, node.end);
    out.push(c);
    off = c.end;
  }
  return out;
}

/** The i-th child, optionally asserting its tag. */
export function child(node: DerNode, index: number, expectedTag?: number): DerNode {
  const c = children(node)[index];
  if (!c) {
    throw new DerError(`Missing child ${index}`);
  }
  expectTag(c, expectedTag);
  return c;
}

/** First child with the given tag, or undefined. */
export function findChild(node: DerNode, tag: number): DerNode | undefined {
  return children(node).find((c) => c.tag === tag);
}

export function expectTag(node: DerNode, expectedTag?: number): DerNode {
  if (expectedTag !== undefined && node.tag !== expectedTag) {
    throw new DerError(
      `Expected tag 0x${expectedTag.toString(16)}, found 0x${node.tag.toString(16)}`
    );
  }
  return node;
}

export function readOid(node: DerNode): string {
  expectTag(node, TAG.OID);
  const b = content(node);
  if (b.length === 0) {
    throw new DerError('Empty OID');
  }
  const parts: number[] = [];
  let value = 0;
  let first = true;
  for (let i = 0; i < b.length; i++) {
    value = value * 128 + (b[i] & 0x7f);
    if (value > Number.MAX_SAFE_INTEGER) {
      throw new DerError('OID arc too large');
    }
    if (!(b[i] & 0x80)) {
      if (first) {
        const top = value < 80 ? Math.floor(value / 40) : 2;
        parts.push(top, value - top * 40);
        first = false;
      } else {
        parts.push(value);
      }
      value = 0;
    }
  }
  if (b[b.length - 1] & 0x80) {
    throw new DerError('Truncated OID');
  }
  return parts.join('.');
}

/** INTEGER as uppercase hex without leading zero bytes (matches X509Certificate.serialNumber). */
export function readIntegerHex(node: DerNode): string {
  expectTag(node, TAG.INTEGER);
  let b = content(node);
  while (b.length > 1 && b[0] === 0) {
    b = b.subarray(1);
  }
  return b.toString('hex').toUpperCase();
}

export function readTime(node: DerNode): Date {
  const s = content(node).toString('latin1');
  let m: RegExpMatchArray | null;
  if (node.tag === TAG.UTC_TIME) {
    m = s.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
    if (!m) {
      throw new DerError(`Bad UTCTime: ${s}`);
    }
    const yy = Number(m[1]);
    const year = yy >= 50 ? 1900 + yy : 2000 + yy;
    return new Date(Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
  }
  if (node.tag === TAG.GENERALIZED_TIME) {
    m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,9}))?Z$/);
    if (!m) {
      throw new DerError(`Bad GeneralizedTime: ${s}`);
    }
    const ms = m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0;
    return new Date(
      Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), ms)
    );
  }
  throw new DerError(`Tag 0x${node.tag.toString(16)} is not a time`);
}

export function readString(node: DerNode): string {
  const b = content(node);
  switch (node.tag) {
    case TAG.UTF8_STRING:
      return b.toString('utf8');
    case TAG.PRINTABLE_STRING:
    case TAG.IA5_STRING:
      return b.toString('ascii');
    case TAG.TELETEX_STRING:
      return b.toString('latin1');
    case TAG.BMP_STRING: {
      if (b.length % 2) {
        throw new DerError('Odd-length BMPString');
      }
      const swapped = Buffer.from(b);
      swapped.swap16();
      return swapped.toString('utf16le');
    }
    case TAG.UNIVERSAL_STRING: {
      if (b.length % 4) {
        throw new DerError('Bad UniversalString length');
      }
      let out = '';
      for (let i = 0; i < b.length; i += 4) {
        out += String.fromCodePoint(b.readUInt32BE(i));
      }
      return out;
    }
    default:
      throw new DerError(`Tag 0x${node.tag.toString(16)} is not a string`);
  }
}
