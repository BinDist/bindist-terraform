/**
 * Certificate chain building to a bundled trust anchor.
 *
 * Only anchors passed in are trusted. A root embedded in the signature is just
 * another intermediate candidate: it terminates the chain only if an anchor
 * with the same subject and key verifies it (or it *is* an anchor, by
 * fingerprint).
 */

import { Certificate } from './certificate.js';

export interface ChainResult {
  /** Leaf first; ends with the anchor when one was reached. */
  chain: Certificate[];
  anchor: Certificate | null;
}

const MAX_DEPTH = 8;

function issuedBy(child: Certificate, parent: Certificate): boolean {
  if (!child.issuerDer.equals(parent.subjectDer)) {
    return false;
  }
  try {
    return child.x509.verify(parent.x509.publicKey);
  } catch {
    return false;
  }
}

export function buildChain(leaf: Certificate, pool: Certificate[], anchors: Certificate[]): ChainResult {
  const chain: Certificate[] = [leaf];
  const used = new Set<string>([leaf.fingerprint]);
  let current = leaf;

  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const asAnchor = anchors.find((a) => a.fingerprint === current.fingerprint);
    if (asAnchor) {
      return { chain, anchor: asAnchor };
    }
    const anchorIssuer = anchors.find((a) => issuedBy(current, a));
    if (anchorIssuer) {
      chain.push(anchorIssuer);
      return { chain, anchor: anchorIssuer };
    }
    const parent = pool.find((p) => !used.has(p.fingerprint) && p.isCa && issuedBy(current, p));
    if (!parent) {
      break;
    }
    chain.push(parent);
    used.add(parent.fingerprint);
    current = parent;
  }
  return { chain, anchor: null };
}
