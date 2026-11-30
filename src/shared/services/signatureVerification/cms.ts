/**
 * PKCS#7 / CMS SignedData parsing and SignerInfo verification — just the
 * parts Authenticode and RFC 3161 timestamps use.
 */

import { createHash, verify as cryptoVerify } from 'crypto';
import {
  child, children, content, DerNode, findChild, parseDer, raw, readIntegerHex,
  readOid, TAG,
} from './der.js';
import { Certificate, parseCertificateSet } from './certificate.js';

export const CMS_OID = {
  SIGNED_DATA: '1.2.840.113549.1.7.2',
  CONTENT_TYPE: '1.2.840.113549.1.9.3',
  MESSAGE_DIGEST: '1.2.840.113549.1.9.4',
  SIGNING_TIME: '1.2.840.113549.1.9.5',
  COUNTER_SIGNATURE: '1.2.840.113549.1.9.6',
  TST_INFO: '1.2.840.113549.1.9.16.1.4',
  SPC_INDIRECT_DATA: '1.3.6.1.4.1.311.2.1.4',
  SPC_PE_IMAGE_DATA: '1.3.6.1.4.1.311.2.1.15',
  SPC_NESTED_SIGNATURE: '1.3.6.1.4.1.311.2.4.1',
  MS_RFC3161_TIMESTAMP: '1.3.6.1.4.1.311.3.3.1',
} as const;

const DIGEST_ALGORITHMS: Record<string, string> = {
  '1.3.14.3.2.26': 'sha1',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
};

/** Signature algorithm OIDs → key family. The hash comes from SignerInfo.digestAlgorithm. */
const SIGNATURE_KEY_FAMILY: Record<string, 'rsa' | 'ecdsa'> = {
  '1.2.840.113549.1.1.1': 'rsa', // rsaEncryption
  '1.2.840.113549.1.1.5': 'rsa', // sha1WithRSAEncryption
  '1.2.840.113549.1.1.11': 'rsa', // sha256WithRSAEncryption
  '1.2.840.113549.1.1.12': 'rsa', // sha384WithRSAEncryption
  '1.2.840.113549.1.1.13': 'rsa', // sha512WithRSAEncryption
  '1.2.840.10045.2.1': 'ecdsa', // ecPublicKey
  '1.2.840.10045.4.1': 'ecdsa', // ecdsa-with-SHA1
  '1.2.840.10045.4.3.2': 'ecdsa', // ecdsa-with-SHA256
  '1.2.840.10045.4.3.3': 'ecdsa', // ecdsa-with-SHA384
  '1.2.840.10045.4.3.4': 'ecdsa', // ecdsa-with-SHA512
};

export class CmsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CmsError';
  }
}

export function digestAlgorithmName(algIdNode: DerNode): string {
  const oid = readOid(child(algIdNode, 0));
  const name = DIGEST_ALGORITHMS[oid];
  if (!name) {
    throw new CmsError(`Unsupported digest algorithm ${oid}`);
  }
  return name;
}

export function hash(alg: string, data: Buffer): Buffer {
  return createHash(alg).update(data).digest();
}

export type SignerId = { issuerDer: Buffer; serialHex: string } | { ski: string };

export interface SignerInfo {
  sid: SignerId;
  digestAlgorithm: string;
  /** The [0] IMPLICIT signedAttrs node, if present. */
  signedAttrs?: DerNode;
  signatureAlgorithmOid: string;
  signature: Buffer;
  /** Unsigned attributes: attribute OID → list of values. */
  unsignedAttrs: Map<string, DerNode[]>;
}

export interface SignedData {
  eContentType: string;
  /** The encapsulated content element (SEQUENCE for Authenticode, OCTET STRING for CMS). */
  eContent: DerNode;
  certificates: Certificate[];
  signerInfos: SignerInfo[];
}

function attributeMap(node: DerNode | undefined): Map<string, DerNode[]> {
  const out = new Map<string, DerNode[]>();
  if (!node) {
    return out;
  }
  for (const attr of children(node)) {
    const oid = readOid(child(attr, 0));
    const values = children(child(attr, 1, TAG.SET));
    out.set(oid, [...(out.get(oid) ?? []), ...values]);
  }
  return out;
}

export function parseSignerInfo(node: DerNode): SignerInfo {
  const parts = children(node);
  // version, sid, digestAlgorithm, [0] signedAttrs?, signatureAlgorithm, signature, [1] unsignedAttrs?
  const sidNode = parts[1];
  let sid: SignerId;
  if (sidNode?.tag === TAG.SEQUENCE) {
    sid = {
      issuerDer: Buffer.from(raw(child(sidNode, 0, TAG.SEQUENCE))),
      serialHex: readIntegerHex(child(sidNode, 1)),
    };
  } else if (sidNode?.tag === TAG.CTX_0_PRIMITIVE) {
    sid = { ski: content(sidNode).toString('hex') };
  } else {
    throw new CmsError('Unsupported SignerIdentifier');
  }
  let i = 2;
  const digestAlgorithm = digestAlgorithmName(parts[i++]);
  let signedAttrs: DerNode | undefined;
  if (parts[i]?.tag === TAG.CTX_0) {
    signedAttrs = parts[i++];
  }
  const sigAlgNode = parts[i++];
  const sigNode = parts[i++];
  if (!sigAlgNode || !sigNode || sigNode.tag !== TAG.OCTET_STRING) {
    throw new CmsError('Truncated SignerInfo');
  }
  const unsigned = parts[i]?.tag === TAG.CTX_1 ? parts[i] : undefined;
  return {
    sid,
    digestAlgorithm,
    signedAttrs,
    signatureAlgorithmOid: readOid(child(sigAlgNode, 0)),
    signature: Buffer.from(content(sigNode)),
    unsignedAttrs: attributeMap(unsigned),
  };
}

/** Parse a ContentInfo wrapping SignedData. */
export function parseSignedData(der: Buffer): SignedData {
  const contentInfo = parseDer(der);
  const ctype = readOid(child(contentInfo, 0));
  if (ctype !== CMS_OID.SIGNED_DATA) {
    throw new CmsError(`ContentInfo is ${ctype}, not SignedData`);
  }
  const sd = child(child(contentInfo, 1, TAG.CTX_0), 0, TAG.SEQUENCE);
  const parts = children(sd);
  // version, digestAlgorithms, encapContentInfo, [0] certificates?, [1] crls?, signerInfos
  const encap = parts[2];
  if (!encap) {
    throw new CmsError('SignedData without content');
  }
  const eContentType = readOid(child(encap, 0));
  const eContentWrapper = findChild(encap, TAG.CTX_0);
  if (!eContentWrapper) {
    throw new CmsError('Detached signatures are not supported');
  }
  const eContent = child(eContentWrapper, 0);
  const certSet = parts.slice(3).find((p) => p.tag === TAG.CTX_0);
  const signerInfoSet = parts[parts.length - 1];
  if (signerInfoSet.tag !== TAG.SET) {
    throw new CmsError('Missing signerInfos');
  }
  return {
    eContentType,
    eContent,
    certificates: parseCertificateSet(certSet),
    signerInfos: children(signerInfoSet).map(parseSignerInfo),
  };
}

export function findSignerCertificate(sid: SignerId, certs: Certificate[]): Certificate {
  const found = certs.find((c) =>
    'ski' in sid ? c.ski === sid.ski : c.serialHex === sid.serialHex && c.issuerDer.equals(sid.issuerDer)
  );
  if (!found) {
    throw new CmsError('Signer certificate not included in the signature');
  }
  return found;
}

/**
 * Verify a SignerInfo:
 *  - signedAttrs.messageDigest equals hash(digestInput),
 *  - signedAttrs.contentType equals expectedContentType (when given),
 *  - the signature over the DER-encoded signedAttrs verifies with the signer's key.
 * Returns the signer certificate. Throws CmsError on any failure.
 */
export function verifySignerInfo(
  si: SignerInfo,
  certs: Certificate[],
  digestInput: Buffer,
  expectedContentType?: string
): Certificate {
  const signer = findSignerCertificate(si.sid, certs);
  if (!si.signedAttrs) {
    throw new CmsError('SignerInfo has no signed attributes');
  }
  const attrs = attributeMap(si.signedAttrs);

  const md = attrs.get(CMS_OID.MESSAGE_DIGEST);
  if (!md || md.length !== 1 || md[0].tag !== TAG.OCTET_STRING) {
    throw new CmsError('Missing or ambiguous messageDigest attribute');
  }
  if (!content(md[0]).equals(hash(si.digestAlgorithm, digestInput))) {
    throw new CmsError('messageDigest does not match the signed content');
  }

  if (expectedContentType !== undefined) {
    const ct = attrs.get(CMS_OID.CONTENT_TYPE);
    if (!ct || ct.length !== 1 || readOid(ct[0]) !== expectedContentType) {
      throw new CmsError('contentType attribute does not match');
    }
  }

  // The signature covers signedAttrs re-tagged from [0] IMPLICIT to SET OF.
  const signedBytes = Buffer.from(raw(si.signedAttrs));
  signedBytes[0] = TAG.SET;

  const family: 'rsa' | 'ecdsa' | undefined = SIGNATURE_KEY_FAMILY[si.signatureAlgorithmOid];
  let ok: boolean;
  switch (family) {
    case 'rsa':
      ok = cryptoVerify(si.digestAlgorithm, signedBytes, signer.x509.publicKey, si.signature);
      break;
    case 'ecdsa':
      ok = cryptoVerify(
        si.digestAlgorithm,
        signedBytes,
        { key: signer.x509.publicKey, dsaEncoding: 'der' },
        si.signature
      );
      break;
    case undefined:
      throw new CmsError(`Unsupported signature algorithm ${si.signatureAlgorithmOid}`);
    default:
      throw new CmsError(`Unhandled key family ${String(family)}`);
  }
  if (!ok) {
    throw new CmsError('Signature does not verify with the signer certificate');
  }
  return signer;
}

/** A signed attribute's single value, if present. */
export function signedAttribute(si: SignerInfo, oid: string): DerNode | undefined {
  return attributeMap(si.signedAttrs).get(oid)?.[0];
}

