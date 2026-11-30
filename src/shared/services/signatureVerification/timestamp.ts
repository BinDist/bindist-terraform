/**
 * Timestamp verification for Authenticode signatures.
 *
 * Two forms exist in the wild:
 *  - RFC 3161 token (unsigned attribute 1.3.6.1.4.1.311.3.3.1): a CMS
 *    SignedData over TSTInfo, whose messageImprint is the hash of the
 *    Authenticode signer's signature value.
 *  - Legacy PKCS#9 countersignature (1.2.840.113549.1.9.6): a SignerInfo
 *    whose messageDigest is the hash of the signature value, with the time in
 *    a signingTime attribute and the TSA certificates in the outer SignedData.
 *
 * A timestamp is only accepted if its TSA chain reaches a bundled
 * timestamping root, the TSA cert carries the timeStamping EKU and was valid
 * at the stated time.
 */

import { child, children, content, expectTag, parseDer, raw, readTime, TAG } from './der.js';
import {
  CMS_OID, CmsError, digestAlgorithmName, hash, parseSignedData, parseSignerInfo,
  signedAttribute, SignerInfo, verifySignerInfo,
} from './cms.js';
import { Certificate, formatName, isValidAt, OID } from './certificate.js';
import { buildChain } from './chain.js';

export interface TimestampResult {
  /** Verified signing time, or null when the timestamp could not be verified. */
  time: Date | null;
  authority: string | null;
  kind: 'rfc3161' | 'countersignature';
  problem?: string;
}

function checkTsa(tsa: Certificate, pool: Certificate[], roots: Certificate[], time: Date): string | undefined {
  if (!tsa.eku.includes(OID.EKU_TIME_STAMPING)) {
    return 'TSA certificate lacks the timeStamping EKU';
  }
  const { chain, anchor } = buildChain(tsa, pool, roots);
  if (!anchor) {
    return 'TSA certificate does not chain to a bundled timestamping root';
  }
  if (!chain.every((c) => isValidAt(c, time))) {
    return 'TSA certificate chain was not valid at the timestamp';
  }
  return undefined;
}

function verifyRfc3161(token: Buffer, signatureValue: Buffer, roots: Certificate[]): TimestampResult {
  const sd = parseSignedData(token);
  if (sd.eContentType !== CMS_OID.TST_INFO) {
    throw new CmsError('Timestamp token does not contain TSTInfo');
  }
  if (sd.eContent.tag !== TAG.OCTET_STRING || sd.signerInfos.length !== 1) {
    throw new CmsError('Malformed timestamp token');
  }
  const tstInfoBytes = content(sd.eContent);
  const tsa = verifySignerInfo(sd.signerInfos[0], sd.certificates, Buffer.from(tstInfoBytes), CMS_OID.TST_INFO);

  // TSTInfo ::= SEQUENCE { version, policy, messageImprint, serialNumber, genTime, ... }
  const tst = children(expectTag(parseDer(Buffer.from(tstInfoBytes)), TAG.SEQUENCE));
  const imprint = tst[2];
  const genTimeNode = tst[4];
  if (!imprint || !genTimeNode) {
    throw new CmsError('Truncated TSTInfo');
  }
  const imprintAlg = digestAlgorithmName(child(imprint, 0, TAG.SEQUENCE));
  const imprintHash = content(child(imprint, 1, TAG.OCTET_STRING));
  if (!imprintHash.equals(hash(imprintAlg, signatureValue))) {
    throw new CmsError('Timestamp messageImprint does not match the signature');
  }
  const time = readTime(genTimeNode);
  const problem = checkTsa(tsa, sd.certificates, roots, time);
  return { time: problem ? null : time, authority: formatName(tsa.subject), kind: 'rfc3161', problem };
}

/**
 * Inspect a SignerInfo's unsigned attributes for a timestamp and verify it.
 * Returns null when the signature carries no timestamp at all.
 */
export function verifyTimestamp(
  si: SignerInfo,
  outerCerts: Certificate[],
  roots: Certificate[]
): TimestampResult | null {
  const rfc = si.unsignedAttrs.get(CMS_OID.MS_RFC3161_TIMESTAMP)?.[0];
  if (rfc) {
    try {
      return verifyRfc3161(Buffer.from(raw(rfc)), si.signature, roots);
    } catch (err) {
      return { time: null, authority: null, kind: 'rfc3161', problem: (err as Error).message };
    }
  }
  const cs = si.unsignedAttrs.get(CMS_OID.COUNTER_SIGNATURE)?.[0];
  if (cs) {
    try {
      const counter = parseSignerInfo(cs);
      const tsa = verifySignerInfo(counter, outerCerts, si.signature);
      const timeNode = signedAttribute(counter, CMS_OID.SIGNING_TIME);
      if (!timeNode) {
        throw new CmsError('Countersignature has no signingTime');
      }
      const time = readTime(timeNode);
      const problem = checkTsa(tsa, outerCerts, roots, time);
      return { time: problem ? null : time, authority: formatName(tsa.subject), kind: 'countersignature', problem };
    } catch (err) {
      return { time: null, authority: null, kind: 'countersignature', problem: (err as Error).message };
    }
  }
  return null;
}

