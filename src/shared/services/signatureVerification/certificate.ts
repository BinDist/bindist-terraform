/**
 * X.509 certificate wrapper: node:crypto's X509Certificate for signature and
 * key operations, plus fields parsed from the DER that node does not expose
 * in a structured form (subject attributes, EKUs, SKI, raw issuer/subject).
 */

import { createHash, X509Certificate } from 'crypto';
import {
  child, children, content, parseDer, raw, readIntegerHex, readOid, readString,
  readTime, TAG, DerNode,
} from './der.js';

export const OID = {
  // Name attributes
  CN: '2.5.4.3',
  SERIAL_NUMBER: '2.5.4.5',
  C: '2.5.4.6',
  L: '2.5.4.7',
  ST: '2.5.4.8',
  O: '2.5.4.10',
  OU: '2.5.4.11',
  BUSINESS_CATEGORY: '2.5.4.15',
  EMAIL: '1.2.840.113549.1.9.1',
  JURISDICTION_C: '1.3.6.1.4.1.311.60.2.1.3',
  // Extensions
  EXT_KEY_USAGE: '2.5.29.37',
  SUBJECT_KEY_ID: '2.5.29.14',
  // EKUs
  EKU_CODE_SIGNING: '1.3.6.1.5.5.7.3.3',
  EKU_TIME_STAMPING: '1.3.6.1.5.5.7.3.8',
  EKU_ANY: '2.5.29.37.0',
  /** Azure Trusted Signing: per-identity EKUs live under this arc. */
  AZURE_IDENTITY_ARC: '1.3.6.1.4.1.311.97.',
  /** Present on every Azure Trusted Signing cert; not identity-specific. */
  AZURE_GENERIC: '1.3.6.1.4.1.311.97.1.0',
} as const;

const SHORT_NAMES: Record<string, string> = {
  [OID.CN]: 'CN',
  [OID.SERIAL_NUMBER]: 'serialNumber',
  [OID.C]: 'C',
  [OID.L]: 'L',
  [OID.ST]: 'ST',
  [OID.O]: 'O',
  [OID.OU]: 'OU',
  [OID.BUSINESS_CATEGORY]: 'businessCategory',
  [OID.EMAIL]: 'E',
  [OID.JURISDICTION_C]: 'jurisdictionC',
};

export interface NameAttribute {
  oid: string;
  value: string;
}

export interface Certificate {
  der: Buffer;
  x509: X509Certificate;
  /** Lowercase hex SHA-256 of the DER, no separators. */
  fingerprint: string;
  serialHex: string;
  issuerDer: Buffer;
  subjectDer: Buffer;
  subject: NameAttribute[];
  issuer: NameAttribute[];
  notBefore: Date;
  notAfter: Date;
  /** Extended key usages; empty when the extension is absent. */
  eku: string[];
  /** Subject key identifier as lowercase hex, if present. */
  ski?: string;
  isCa: boolean;
}

function parseName(node: DerNode): NameAttribute[] {
  const out: NameAttribute[] = [];
  for (const rdn of children(node)) {
    for (const atv of children(rdn)) {
      const oid = readOid(child(atv, 0));
      let value: string;
      try {
        value = readString(child(atv, 1));
      } catch {
        value = `#${content(child(atv, 1)).toString('hex')}`;
      }
      out.push({ oid, value });
    }
  }
  return out;
}

export function parseCertificate(der: Buffer): Certificate {
  const certNode = parseDer(der);
  const tbs = child(certNode, 0, TAG.SEQUENCE);
  const fields = children(tbs);
  let i = 0;
  if (fields[i]?.tag === TAG.CTX_0) {
    i++; // explicit version
  }
  const serialHex = readIntegerHex(fields[i++]);
  i++; // signature algorithm
  const issuerNode = fields[i++];
  const validity = fields[i++];
  const subjectNode = fields[i++];
  if (!issuerNode || !validity || !subjectNode) {
    throw new Error('Truncated certificate');
  }

  let eku: string[] = [];
  let ski: string | undefined;
  const extsWrapper = fields.slice(i).find((f) => f.tag === TAG.CTX_3);
  if (extsWrapper) {
    for (const ext of children(child(extsWrapper, 0, TAG.SEQUENCE))) {
      const parts = children(ext);
      const extOid = readOid(parts[0]);
      const value = parts[parts.length - 1]; // OCTET STRING (critical flag may precede it)
      if (extOid === OID.EXT_KEY_USAGE) {
        const seq = parseDer(Buffer.from(content(value)));
        eku = children(seq).map(readOid);
      } else if (extOid === OID.SUBJECT_KEY_ID) {
        const octets = parseDer(Buffer.from(content(value)));
        ski = content(octets).toString('hex');
      }
    }
  }

  const x509 = new X509Certificate(der);
  return {
    der,
    x509,
    fingerprint: createHash('sha256').update(der).digest('hex'),
    serialHex,
    issuerDer: Buffer.from(raw(issuerNode)),
    subjectDer: Buffer.from(raw(subjectNode)),
    issuer: parseName(issuerNode),
    subject: parseName(subjectNode),
    notBefore: readTime(child(validity, 0)),
    notAfter: readTime(child(validity, 1)),
    eku,
    ski,
    isCa: x509.ca,
  };
}

export function nameAttr(attrs: NameAttribute[], oid: string): string | undefined {
  return attrs.find((a) => a.oid === oid)?.value;
}

/** Human-readable name, most specific first: "CN=..., O=..., C=...". */
export function formatName(attrs: NameAttribute[]): string {
  return [...attrs]
    .reverse()
    .map((a) => `${SHORT_NAMES[a.oid] ?? a.oid}=${a.value}`)
    .join(', ');
}

export function isValidAt(cert: Certificate, t: Date): boolean {
  return cert.notBefore.getTime() <= t.getTime() && t.getTime() <= cert.notAfter.getTime();
}

/** Parse the certificates [0] IMPLICIT SET of a SignedData, skipping non-X.509 entries. */
export function parseCertificateSet(setNode: DerNode | undefined): Certificate[] {
  if (!setNode) {
    return [];
  }
  const out: Certificate[] = [];
  const seen = new Set<string>();
  for (const c of children(setNode)) {
    if (c.tag !== TAG.SEQUENCE) {
      continue; // attribute certificates etc.
    }
    const cert = parseCertificate(Buffer.from(raw(c)));
    if (!seen.has(cert.fingerprint)) {
      seen.add(cert.fingerprint);
      out.push(cert);
    }
  }
  return out;
}

