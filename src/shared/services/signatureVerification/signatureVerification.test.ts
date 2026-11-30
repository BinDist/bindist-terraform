/**
 * Authenticode verification tests.
 *
 * Synthetic cases always run. Real-binary cases run only when
 * SIGNVERIFY_SAMPLES points at a directory holding (third-party binaries are
 * not committed):
 *   npp-notepad++.exe   Notepad++ 8.9.9.1 x64 notepad++.exe (GlobalSign OV, long-lived cert)
 *   npp-GUP.exe         Notepad++ 8.9.9.1 x64 updater/GUP.exe
 *   azure-signed.exe    any Azure Trusted Signing-signed exe (3-day cert, embedded root)
 *   unsigned.exe        any unsigned PE
 * Expected organisations can be overridden with SIGNVERIFY_NPP_ORG / SIGNVERIFY_AZURE_ORG.
 */

import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { bufferSource, normalizeOrganization, verifyPeSignature } from './index.js';
import { matchesSigner } from './match.js';
import { DerError, parseDer, readOid, readTime } from './der.js';
import { CODE_SIGNING_ROOTS, defaultRootStore, loadRoots, TIMESTAMPING_ROOTS } from './roots.js';

/** Minimal PE32 header with an empty data directory. */
function syntheticPe({ certOffset = 0, certSize = 0, size = 1024 } = {}): Buffer {
  const b = Buffer.alloc(size);
  b.write('MZ', 0, 'latin1');
  const pe = 0x80;
  b.writeUInt32LE(pe, 0x3c);
  b.write('PE\0\0', pe, 'latin1');
  b.writeUInt16LE(0x14c, pe + 4); // machine i386
  b.writeUInt16LE(224, pe + 20); // SizeOfOptionalHeader (PE32, 16 dirs)
  const opt = pe + 24;
  b.writeUInt16LE(0x10b, opt);
  b.writeUInt32LE(16, opt + 92); // NumberOfRvaAndSizes
  b.writeUInt32LE(certOffset, opt + 96 + 32);
  b.writeUInt32LE(certSize, opt + 96 + 36);
  return b;
}

describe('DER reader', () => {
  it('decodes OIDs', () => {
    expect(readOid(parseDer(Buffer.from('06092a864886f70d010702', 'hex')))).toBe('1.2.840.113549.1.7.2');
  });

  it('rejects lengths that exceed the buffer', () => {
    expect(() => parseDer(Buffer.from('3010020101', 'hex'))).toThrow(DerError);
  });

  it('rejects indefinite lengths', () => {
    expect(() => parseDer(Buffer.from('30800000', 'hex'))).toThrow(DerError);
  });

  it('parses GeneralizedTime with fractions', () => {
    const node = parseDer(Buffer.concat([Buffer.from([0x18, 19]), Buffer.from('20261129234856.665Z')]));
    expect(readTime(node).toISOString()).toBe('2026-11-29T23:48:56.665Z');
  });
});

describe('bundled roots', () => {
  it('match their recorded fingerprints', () => {
    expect(loadRoots(CODE_SIGNING_ROOTS)).toHaveLength(CODE_SIGNING_ROOTS.length);
    expect(loadRoots(TIMESTAMPING_ROOTS)).toHaveLength(TIMESTAMPING_ROOTS.length);
  });

  it('fail loudly when a PEM and fingerprint disagree', () => {
    const tampered = [{ ...CODE_SIGNING_ROOTS[0], fingerprint: '00'.repeat(32) }];
    expect(() => loadRoots(tampered)).toThrow(/fingerprint/);
  });
});

describe('signer matching', () => {
  const identity = {
    organization: 'GDK Software B.V.',
    country: 'NL',
    ekus: ['1.3.6.1.5.5.7.3.3', '1.3.6.1.4.1.311.97.1.2.3'],
    rootFingerprint: 'aabb',
  };

  it('normalises case and whitespace but nothing else', () => {
    expect(normalizeOrganization('  gdk   software b.v. ')).toBe('gdk software b.v.');
    expect(matchesSigner(identity, { organization: 'gdk software  B.V.' })).toBe(true);
    expect(matchesSigner(identity, { organization: 'GDK Software BV' })).toBe(false);
    expect(matchesSigner(identity, { organization: '' })).toBe(false);
  });

  it('applies optional tighteners', () => {
    expect(matchesSigner(identity, { organization: 'GDK Software B.V.', country: 'nl' })).toBe(true);
    expect(matchesSigner(identity, { organization: 'GDK Software B.V.', country: 'BE' })).toBe(false);
    expect(matchesSigner(identity, { organization: 'GDK Software B.V.', azureIdentityOid: '1.3.6.1.4.1.311.97.1.2.3' })).toBe(true);
    expect(matchesSigner(identity, { organization: 'GDK Software B.V.', azureIdentityOid: '1.3.6.1.4.1.311.97.9' })).toBe(false);
    expect(matchesSigner(identity, { organization: 'GDK Software B.V.', rootFingerprint: 'AA:BB' })).toBe(true);
    expect(matchesSigner(identity, { organization: 'GDK Software B.V.', rootFingerprint: 'ccdd' })).toBe(false);
  });
});

describe('synthetic PE files', () => {
  it('reports non-PE files', async () => {
    const r = await verifyPeSignature(bufferSource(Buffer.from('just a text file, not an executable at all....................')));
    expect(r.status).toBe('not_pe');
  });

  it('reports unsigned PE files', async () => {
    expect((await verifyPeSignature(bufferSource(syntheticPe()))).status).toBe('unsigned');
  });

  it('reports a certificate table pointing past the end of the file as malformed', async () => {
    const r = await verifyPeSignature(bufferSource(syntheticPe({ certOffset: 0x400, certSize: 0x1000 })));
    expect(r.status).toBe('malformed');
  });

  it('reports garbage in the certificate table as malformed', async () => {
    const b = syntheticPe({ certOffset: 0x200, certSize: 0x20 });
    b.writeUInt32LE(0x20, 0x200);
    b.writeUInt16LE(0x0200, 0x204);
    b.writeUInt16LE(0x0002, 0x206);
    b.fill(0x41, 0x208, 0x220);
    expect((await verifyPeSignature(bufferSource(b))).status).toBe('malformed');
  });
});

const SAMPLES = process.env.SIGNVERIFY_SAMPLES;
const sample = (name: string) => (SAMPLES ? path.join(SAMPLES, name) : '');
const has = (name: string) => Boolean(SAMPLES) && existsSync(sample(name));
const NPP_ORG = process.env.SIGNVERIFY_NPP_ORG ?? 'NOTEPAD++';
const AZURE_ORG = process.env.SIGNVERIFY_AZURE_ORG;
/** Well after every sample's leaf cert expired: validity must come from the timestamp. */
const FUTURE = new Date('2029-06-01T00:00:00Z');

describe.skipIf(!has('npp-notepad++.exe'))('Notepad++ (GlobalSign OV)', () => {
  const file = () => readFileSync(sample('npp-notepad++.exe'));

  it('is valid with no trusted signers configured', async () => {
    const r = await verifyPeSignature(bufferSource(file()));
    expect(r.status).toBe('valid');
    expect(r.signer?.organization).toBe(NPP_ORG);
    expect(r.signatures[0].trustedRoot?.name).toContain('GlobalSign Code Signing Root R45');
    expect(r.signatures[0].timestampAuthority).toContain('GlobalSign');
  });

  it('matches its organisation as a trusted signer', async () => {
    const r = await verifyPeSignature(bufferSource(file()), {
      trustedSigners: [{ organization: 'Someone Else' }, { organization: NPP_ORG.toLowerCase() }],
    });
    expect(r.status).toBe('valid');
    expect(r.matchedSignerIndex).toBe(1);
  });

  it('is a signer mismatch for another organisation', async () => {
    const r = await verifyPeSignature(bufferSource(file()), { trustedSigners: [{ organization: 'Acme B.V.' }] });
    expect(r.status).toBe('signer_mismatch');
  });

  it('stays valid after the certificate expires, thanks to the timestamp', async () => {
    const r = await verifyPeSignature(bufferSource(file()), { now: FUTURE });
    expect(r.status).toBe('valid');
    expect(r.signingTime).not.toBeNull();
  });

  it('is untrusted when its root is not bundled', async () => {
    const roots = defaultRootStore();
    const r = await verifyPeSignature(bufferSource(file()), {
      roots: { ...roots, codeSigning: roots.codeSigning.filter((c) => !c.subject.some((a) => a.value.includes('GlobalSign'))) },
    });
    expect(r.status).toBe('untrusted');
  });

  it('is invalid after a single byte changes', async () => {
    const b = Buffer.from(file());
    b[0x5000] ^= 0xff;
    const r = await verifyPeSignature(bufferSource(b));
    expect(r.status).toBe('invalid');
    expect(r.reason).toMatch(/do not match the signed digest/);
  });

  it('ignores the header checksum field (excluded from the digest)', async () => {
    const b = Buffer.from(file());
    const pe = b.readUInt32LE(0x3c);
    b.writeUInt32LE(0xdeadbeef, pe + 24 + 64);
    expect((await verifyPeSignature(bufferSource(b))).status).toBe('valid');
  });
});

describe.skipIf(!has('npp-notepad++.exe') || !has('npp-GUP.exe'))('grafted signature', () => {
  it('rejects a genuine signature copied onto another executable', async () => {
    const donor = readFileSync(sample('npp-notepad++.exe'));
    const victim = readFileSync(sample('npp-GUP.exe'));
    const certEntry = (b: Buffer) => {
      const pe = b.readUInt32LE(0x3c);
      const opt = pe + 24;
      return opt + (b.readUInt16LE(opt) === 0x20b ? 112 : 96) + 32;
    };
    const dOff = donor.readUInt32LE(certEntry(donor));
    const dLen = donor.readUInt32LE(certEntry(donor) + 4);
    const vOff = victim.readUInt32LE(certEntry(victim));
    const body = Buffer.from(victim.subarray(0, vOff));
    body.writeUInt32LE(body.length, certEntry(victim));
    body.writeUInt32LE(dLen, certEntry(victim) + 4);
    const grafted = Buffer.concat([body, donor.subarray(dOff, dOff + dLen)]);

    const r = await verifyPeSignature(bufferSource(grafted), { trustedSigners: [{ organization: NPP_ORG }] });
    expect(r.status).toBe('invalid');
  });
});

describe.skipIf(!has('azure-signed.exe'))('Azure Trusted Signing', () => {
  const file = () => readFileSync(sample('azure-signed.exe'));

  it('is valid long after its 3-day certificate expired, via the timestamp', async () => {
    const r = await verifyPeSignature(bufferSource(file()), { now: FUTURE });
    expect(r.status).toBe('valid');
    if (AZURE_ORG) {
      expect(r.signer?.organization).toBe(AZURE_ORG);
    }
    expect(r.signer?.azureIdentityOid).toMatch(/^1\.3\.6\.1\.4\.1\.311\.97\./);
    expect(r.signatures[0].trustedRoot?.name).toContain('Microsoft Identity Verification Root');
    const days = (Date.parse(r.signer!.notAfter) - Date.parse(r.signer!.notBefore)) / 86_400_000;
    expect(days).toBeLessThanOrEqual(4);
  });

  it('is expired when the timestamp is not trusted', async () => {
    const roots = defaultRootStore();
    const r = await verifyPeSignature(bufferSource(file()), { now: FUTURE, roots: { ...roots, timestamping: [] } });
    expect(r.status).toBe('expired');
  });

  it('does not trust the root embedded in the file', async () => {
    const roots = defaultRootStore();
    const r = await verifyPeSignature(bufferSource(file()), { now: FUTURE, roots: { ...roots, codeSigning: [] } });
    expect(r.status).toBe('untrusted');
  });

  it('honours an Azure identity OID pin', async () => {
    const first = await verifyPeSignature(bufferSource(file()), { now: FUTURE });
    const org = first.signer!.organization!;
    const ok = await verifyPeSignature(bufferSource(file()), {
      now: FUTURE,
      trustedSigners: [{ organization: org, azureIdentityOid: first.signer!.azureIdentityOid! }],
    });
    expect(ok.status).toBe('valid');
    const wrong = await verifyPeSignature(bufferSource(file()), {
      now: FUTURE,
      trustedSigners: [{ organization: org, azureIdentityOid: '1.3.6.1.4.1.311.97.1.2.3.4' }],
    });
    expect(wrong.status).toBe('signer_mismatch');
  });
});

describe.skipIf(!has('unsigned.exe'))('unsigned sample', () => {
  it('is unsigned', async () => {
    expect((await verifyPeSignature(bufferSource(readFileSync(sample('unsigned.exe'))))).status).toBe('unsigned');
  });
});
