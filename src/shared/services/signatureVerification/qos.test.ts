import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { eddsa } from '@noble/curves/abstract/edwards.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { describe, expect, it } from 'vitest';
import { isUsableQosKey, needsQosSignature, verifyQosPackage, type QosPackage } from './qos.js';

const b2 = (data: Uint8Array, dkLen: number) => Buffer.from(blake2b(data, { dkLen }));
const hash = Object.assign((d: Uint8Array) => blake2b(d, { dkLen: 64 }), {
  outputLen: 64, blockLen: 128, create: () => blake2b.create({ dkLen: 64 }),
});
const scheme = eddsa(ed25519.Point, hash as never, {
  adjustScalarBytes: (s) => {
    const b = Uint8Array.from(s);
    b[0] &= 248;
    b[31] = (b[31] & 127) | 64;
    return b;
  },
});
const secret = Buffer.alloc(32, 7);
const publicKey = Buffer.from(scheme.getPublicKey(secret)).toString('hex');
const keys = [{ publicKey: 'aa'.repeat(32), label: 'Other' }, { publicKey, label: 'Acme key' }];

function sign(manifest: Buffer, permissions = 0): Buffer {
  const blocks = [];
  for (let i = 0; i < manifest.length; i += 4096) blocks.push(b2(manifest.subarray(i, i + 4096), 32));
  const head = Buffer.alloc(32);
  head.write('QOS-SIGN', 'latin1');
  [1, manifest.length, 4096, permissions].forEach((v, i) => head.writeUInt32LE(v, 8 + 4 * i));
  b2(Buffer.from(publicKey, 'hex'), 8).copy(head, 24);
  const table = Buffer.concat(blocks);
  return Buffer.concat([table, head, scheme.sign(b2(Buffer.concat([head, table]), 64), secret)]);
}

const archive = { name: 'tool-1.0.0.tar.gz', size: 1000, sha256: 'ab'.repeat(32) };
const content = { name: 'tool', version: '1.0.0', archive, padding: 'x'.repeat(9000) };
function pkg(change: object = {}, extra: Partial<QosPackage> = {}): QosPackage {
  const manifest = Buffer.from(JSON.stringify({ ...content, ...change }));
  return { applicationId: 'acme-tool', version: '1.0.0', archive, manifest, signature: sign(manifest), ...extra };
}
const flip = (b: Buffer, at: number) => {
  const copy = Buffer.from(b);
  copy[at < 0 ? b.length + at : at] ^= 1;
  return copy;
};
const status = (p: QosPackage, k = keys) => verifyQosPackage(p, k).status;

describe('verifyQosPackage', () => {
  it('accepts a signed package and names the key', () => {
    expect(verifyQosPackage(pkg(), keys)).toMatchObject({ type: 'qos', status: 'valid', signedBy: 'Acme key', reason: null });
    expect(status(pkg({}, { applicationId: 'tool' }))).toBe('valid');
  });

  it('rejects any change to the manifest or signature', () => {
    const good = pkg();
    for (const at of [0, 5000, -1]) {
      expect(status({ ...good, manifest: flip(good.manifest, at) })).toBe('invalid');
    }
    for (const at of [0, 40, -1, -40, -64]) {
      expect(status({ ...good, signature: flip(good.signature, at) })).toBe('invalid');
    }
    expect(status({ ...good, signature: flip(good.signature, -76) })).toBe('invalid'); // permission bit 0
  });

  it('rejects malformed signature files', () => {
    const good = pkg();
    for (const at of [-96, -88, -84, -80, -75]) {
      expect(status({ ...good, signature: flip(good.signature, at) })).toBe('malformed');
    }
    for (const signature of [Buffer.alloc(0), good.signature.subarray(1), Buffer.concat([good.signature, Buffer.alloc(1)])]) {
      expect(status({ ...good, signature })).toBe('malformed');
    }
    expect(status({ ...good, manifest: Buffer.concat([good.manifest, Buffer.from(' ')]) })).toBe('malformed');
    const empty = Buffer.alloc(0);
    expect(status({ ...good, manifest: empty, signature: sign(empty) })).toBe('malformed');
  });

  it('rejects keys the tenant did not list', () => {
    expect(verifyQosPackage(pkg(), [keys[0]])).toMatchObject({ status: 'signer_mismatch', signedBy: null });
    expect(status(pkg(), [])).toBe('signer_mismatch');
  });

  it('rejects another archive', () => {
    for (const change of [{ name: 'other.tar.gz' }, { size: 1001 }, { sha256: 'cd'.repeat(32) }]) {
      expect(status(pkg({}, { archive: { ...archive, ...change } }))).toBe('invalid');
    }
  });

  it('rejects a package uploaded as another application or version', () => {
    expect(status(pkg({}, { version: '1.0.1' }))).toBe('wrong_package');
    for (const applicationId of ['other', 'mytool', 'tool-extra']) {
      expect(status(pkg({}, { applicationId }))).toBe('wrong_package');
    }
  });

  it('rejects signed manifests without the needed fields', () => {
    for (const change of [{ name: undefined }, { name: '' }, { version: 1 }, { archive: undefined }, { archive: {} }]) {
      expect(status(pkg(change))).toBe('malformed');
    }
    for (const text of ['null', '[]', 'not json']) {
      const manifest = Buffer.from(text);
      expect(status(pkg({}, { manifest, signature: sign(manifest) }))).toBe('malformed');
    }
  });
});

describe('QOS keys and file names', () => {
  it('accepts only usable keys', () => {
    expect(isUsableQosKey(publicKey)).toBe(true);
    const identity = '01' + '00'.repeat(31);
    for (const bad of ['', publicKey.slice(2), `${publicKey}00`, 'zz'.repeat(32), identity, '00'.repeat(32)]) {
      expect(isUsableQosKey(bad)).toBe(false);
    }
  });

  it('knows which files need a signature', () => {
    expect(['a.tar.gz', 'a.TGZ', 'manifest.sig'].every(needsQosSignature)).toBe(true);
    expect(['a.zip', 'manifest.json', 'a.gz', 'readme.txt'].some(needsQosSignature)).toBe(false);
  });
});

const samples = path.join(process.env.SIGNVERIFY_SAMPLES ?? '/nonexistent', 'qos');
describe.skipIf(!existsSync(samples))('real QOS packages', () => {
  it('verifies what the QOS tools signed', () => {
    const key = { publicKey: '49eecd344af7eb26b844558912f41b9d4ca9dbdc554df4193872d30c75cb2c41', label: 'QOS' };
    for (const dir of readdirSync(samples)) {
      const read = (name: string) => readFileSync(path.join(samples, dir, name));
      const manifest = read('manifest.json');
      const { name, version, archive: a } = JSON.parse(manifest.toString());
      const data = read(a.name);
      const real = { name: a.name, size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
      const p = { applicationId: `qos-test2-${name}`, version, archive: real, manifest, signature: read('manifest.sig') };
      expect(verifyQosPackage(p, [key]).status, dir).toBe('valid');
      expect(verifyQosPackage({ ...p, manifest: flip(manifest, 10) }, [key]).status, dir).toBe('invalid');
    }
  });
});
