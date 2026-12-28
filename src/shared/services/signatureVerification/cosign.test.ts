/**
 * Tests for cosign signatures. SAMPLES come from the real cosign v3.1.7, made
 * offline with throwaway keys; the other cases sign with keys made here.
 */

import { createHash, generateKeyPairSync, sign, type KeyObject } from 'crypto';
import { describe, expect, it } from 'vitest';
import {
  isChecksumFile, normalizeCosignKey, readChecksumFile, verifyCosignBundleFile, verifyCosignFile,
  type CosignEvidence, type CosignKey, type SmallFile,
} from './cosign.js';

const SIGNED_CONTENT = Buffer.from('hello world\n');
const SAMPLES = {
  p256: {
    pem: "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEDX76s5ppM95ecUJ3chnsue1Ms5ef\nRjDvAQ9mXn5WKoMJ2a9/JFlXzsq1pq/G7lZadhSdXvJsAHj7NFftoeV/Ng==\n-----END PUBLIC KEY-----\n",
    bundle: "{\"mediaType\": \"application/vnd.dev.sigstore.bundle.v0.3+json\", \"verificationMaterial\": {\"publicKey\": {\"hint\": \"r2y4VW62xnoAi7i8D1lXZLiAz4AEjRyVGbLX5GId22Q=\"}}, \"messageSignature\": {\"messageDigest\": {\"algorithm\": \"SHA2_256\", \"digest\": \"qUiQTy8PR5uPgZdpSzAYSw0u0cHNKh7A+4XSmaGSpEc=\"}, \"signature\": \"MEUCIElvcbQXZe/CEEULrkG9r6sVGl1fqiko6V1rvKh9BkNpAiEA/x3QgPDalmGMPhf+RNlpZAcH0xiG9kpZg0VNhyHU3xs=\"}}",
  },
  p384: {
    pem: "-----BEGIN PUBLIC KEY-----\nMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAECfP94Y7mPsCMJsUsoxa7DGKTm9+kJCiG\nA9B4Dx+trqXxWe81FjlNXxYPOdmo8dv/mqYp1qLo2T2LyeEa1ILUney99Ub0Z+4E\nUwf09Axy6pqAjXzhV1jSQTHmh/rGnRgk\n-----END PUBLIC KEY-----\n",
    bundle: "{\"mediaType\": \"application/vnd.dev.sigstore.bundle.v0.3+json\", \"verificationMaterial\": {\"publicKey\": {\"hint\": \"R8ATRDBZK+/szRG//7cS1RQmoB5MPqjobC5yJfAAmps=\"}}, \"messageSignature\": {\"messageDigest\": {\"algorithm\": \"SHA2_384\", \"digest\": \"aztp/wpATyjXXpigZtP8ZP/9mUCHDMaL7OKFRbmnUIazQ9ehNmg4CD5Ljzym/TyA\"}, \"signature\": \"MGUCMCVEeywdxGmgnpxC4ehrltk8AQPIipxB9kPY9r+Y1riJjiZRz2Cmwdlopr8pIgv4dwIxAKz6psy1rg0UJbr2jXzcPDnHRZUKJG16eDN7bCIi0TlYBGGZlroh5vlaNB+tDijOTg==\"}}",
  },
  rsa: {
    pem: "-----BEGIN PUBLIC KEY-----\nMIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAlENEzIrb7ffuB/sLFic/\nEXTBd2oJgfqdjFQ5rNzrQzKSS4natYOSMX0S1Q2AT6v+8M3wkCqiYJaYTnAHoSOl\n4Xa3d8JXSQQdNiiZRJum3IArMDuZ4Ranf5u2NyQHRPDDPLJHmxL8aL63t7FADvhW\ny3qnnDuieoYwcxPnFltDuimlSq9z93GWOklCukCMZEe0H3pZgLvfgXgAnx3t2Nej\nSLtn1zNRL9kYtGuIHXL/xsCzQgUamBOX/FSJWDR7WOG6sSAs0IOrE8L45J+OzQy5\n9sXqH9QqA5GWbEkYDxPIVZF87/ZhPrj5aH4ueNcMYIOA8vtYP29+6Usdr4+jXzo4\n0xrWn05kKDBNBk0NytYNdy3Zbw4zketSbb8GjK3+kjZtI9FCKruVaguhzSj/mJxK\ndTEYBas8xf05O450F3wfi1lDEjzx6pNdSN4I54pr3QnUxJ5+raWGmjkSmSd3STeC\nuB/JBTh7D3hCKmOGtVLhDDzaqRImYNNOAMRga0Z7v05jAgMBAAE=\n-----END PUBLIC KEY-----\n",
    bundle: "{\"mediaType\": \"application/vnd.dev.sigstore.bundle.v0.3+json\", \"verificationMaterial\": {\"publicKey\": {\"hint\": \"L4esu8EcWHi0HM0zutcyucJIPNZ8d6eTyXGrRRdSARk=\"}}, \"messageSignature\": {\"messageDigest\": {\"algorithm\": \"SHA2_256\", \"digest\": \"qUiQTy8PR5uPgZdpSzAYSw0u0cHNKh7A+4XSmaGSpEc=\"}, \"signature\": \"h9R621zH3ULkSuc2wMQWex0ofMnVRz2SwoRfpJBb51bXYjOcojEVn35Wrw2UVCS2zbMkJFkRGsP20CsoSek+klEqdrK+3ezkWB/i+62wg21nZW2s/Id/SZDeuXU9wwWG0icHn68udy/islSlHW5nzBHXokVIeKaYCpfKxYWGhN0eTrfdhYPhgw2ZLSkKzRvE/xuSl78sJ5ukd+9vJEbET83PTU0nwWuQOPMaXKvBE3AGzJxKmlb8Jv5aoKob9gSDVhOO1kWSkYokyCVe22gXkxiDI4R2qUxd4tX7WNCgKwfnSXbZ2lM65Q/bazHAvlDi7+qXTe83zzYqpUcO2kD9LpoUvET6YTYciT/2C5dK49JG/R1iwrny34YVLUBV55NItwZZPaL2xtoaI8xCeQgHeTEjbUtoeM199jnSQ+5UDKTL9Q6nUqFC6O/BnhAYf6JvUFQR5AOCB4gdPxUu4GKyLpWPH4sYnUPoDOHESM352ZXXJIME0Zw0KGZyKjMtkb05\"}}",
  },
};

const digests = (b: Buffer) => ({
  sha256: createHash('sha256').update(b).digest('hex'),
  sha384: createHash('sha384').update(b).digest('hex'),
});
const spki = (key: KeyObject) => key.export({ format: 'der', type: 'spki' }).toString('base64');
const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const ours: CosignKey = { publicKey: spki(pair.publicKey), label: 'Acme key' };
const hintOf = (key: string) => createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64');

const file = Buffer.from('some program');
function bundle(content: Buffer, { key = pair.privateKey, hint = hintOf(ours.publicKey), change = {} } = {}): Buffer {
  return Buffer.from(
    JSON.stringify({
      mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
      verificationMaterial: { publicKey: { hint } },
      messageSignature: { messageDigest: { algorithm: 'SHA2_256', digest: 'x' }, signature: sign('sha256', content, key).toString('base64') },
      ...change,
    })
  );
}
const small = (name: string, content: Buffer | null): SmallFile => ({ name, content });
const check = (evidence: Partial<CosignEvidence>, content = file, keys = [ours]) =>
  verifyCosignFile({ name: 'app.bin', digests: digests(content) }, { copies: 1, bundles: [], checksumFiles: [], ...evidence }, keys);
const withBundle = (content: Buffer | null, of = file, keys = [ours]) => check({ bundles: [small('app.bin.sigstore.json', content)] }, of, keys);

describe.each(Object.entries(SAMPLES))('a real cosign signature with %s', (_name, sample) => {
  const key = { publicKey: normalizeCosignKey(sample.pem)!, label: 'Real' };

  it('passes, and fails for another file or key', () => {
    const b = Buffer.from(sample.bundle);
    expect(withBundle(b, SIGNED_CONTENT, [ours, key])).toEqual({
      status: 'valid', reason: null, signedBy: 'Real', coveredBy: 'app.bin.sigstore.json',
    });
    expect(withBundle(b, file, [key]).status).toBe('invalid');
    expect(withBundle(b, SIGNED_CONTENT, [ours]).status).toBe('signer_mismatch');
  });

  it('fails when any byte of the signature changes', () => {
    const parsed = JSON.parse(sample.bundle) as { messageSignature: { signature: string } };
    const signature = Buffer.from(parsed.messageSignature.signature, 'base64');
    for (let i = 0; i < signature.length; i += 7) {
      const changed = Buffer.from(signature);
      changed[i] ^= 1;
      const b = { ...parsed, messageSignature: { signature: changed.toString('base64') } };
      expect(withBundle(Buffer.from(JSON.stringify(b)), SIGNED_CONTENT, [key]).status).toBe('invalid');
    }
  });
});

describe('bundles', () => {
  it('does not trust the hint or the digest in the bundle', () => {
    expect(withBundle(bundle(file, { hint: 'wrong' })).status).toBe('valid');
    expect(withBundle(bundle(file, { key: other.privateKey })).status).toBe('invalid');
    expect(withBundle(bundle(file, { key: other.privateKey, hint: hintOf(spki(other.publicKey)) })).status).toBe('signer_mismatch');
  });

  it('never uses a key or certificate from the bundle', () => {
    const attack = (material: object) =>
      withBundle(bundle(file, { key: other.privateKey, change: { verificationMaterial: material } })).status;
    expect(attack({ publicKey: { hint: '', rawBytes: spki(other.publicKey) } })).toBe('signer_mismatch');
    expect(attack({ certificate: { rawBytes: spki(other.publicKey) } })).toBe('signer_mismatch');
  });

  it.each([
    ['a missing file', null],
    ['text', Buffer.from('hello')],
    ['null', Buffer.from('null')],
    ['the old bundle format', Buffer.from('{"base64Signature":"AAAA","cert":"x"}')],
    ['an older media type', bundle(file, { change: { mediaType: 'application/vnd.dev.sigstore.bundle+json;version=0.1' } })],
    ['an attestation', bundle(file, { change: { dsseEnvelope: { payload: '' } } })],
    ['no signature', bundle(file, { change: { messageSignature: {} } })],
  ])('refuses %s', (_name, content) => {
    expect(withBundle(content).status).toBe('malformed');
    expect(verifyCosignBundleFile(small('app.bin.sigstore.json', content), true).status).toBe('malformed');
  });

  it('refuses duplicates and reports files without a signature', () => {
    const b = small('app.bin.sigstore.json', bundle(file));
    expect(check({ bundles: [b, b] }).status).toBe('malformed');
    expect(check({ bundles: [b], copies: 2 }).status).toBe('malformed');
    expect(check({}).status).toBe('unsigned');
  });

  it('has nothing to report on a real bundle, unless its file is missing', () => {
    const b = small('app.bin.sigstore.json', bundle(file));
    expect(verifyCosignBundleFile(b, true).status).toBe('not_pe');
    expect(verifyCosignBundleFile(b, false).status).toBe('unsigned');
  });

  it('accepts an old file as a new version: the signature does not name one (known limit)', () => {
    expect(withBundle(bundle(file)).status).toBe('valid');
  });
});

describe('checksum files', () => {
  const sums = (text: string, signed = Buffer.from(text), key = pair.privateKey) => ({
    checksumFiles: [
      { ...small('checksums.txt', Buffer.from(text)), bundles: [small('checksums.txt.sigstore.json', bundle(signed, { key }))] },
    ],
  });
  const line = (content = file, name = 'app.bin') => `${digests(content).sha256}  ${name}\n`;

  it('covers the files it lists', () => {
    expect(check(sums(line() + line(Buffer.from('x'), 'not-uploaded.bin')))).toEqual({
      status: 'valid', reason: null, signedBy: 'Acme key', coveredBy: 'checksums.txt',
    });
    expect(check(sums(line(Buffer.from('x')))).status).toBe('invalid');
    expect(check(sums(line(file, 'other.bin'))).status).toBe('unsigned');
  });

  it('covers nothing when it was changed, signed by another or not signed', () => {
    expect(check(sums(line(), Buffer.from('before'))).status).toBe('invalid');
    expect(check(sums(line(), undefined, other.privateKey)).status).toBe('invalid');
    const unsigned = { ...sums(line()).checksumFiles[0], bundles: [] };
    expect(check({ checksumFiles: [unsigned] }).status).toBe('unsigned');
  });

  it('is an alternative to a bundle of its own', () => {
    const broken = [small('app.bin.sigstore.json', Buffer.from('x'))];
    expect(check({ ...sums(line()), bundles: broken }).status).toBe('valid');
    expect(check({ ...sums(line(Buffer.from('x'))), bundles: [small('app.bin.sigstore.json', bundle(file))] }).status).toBe('valid');
  });

  it('is read strictly', () => {
    const hash = digests(file).sha256;
    expect(readChecksumFile(Buffer.from(`${hash} *a b.exe\r\n${hash.toUpperCase()}  c\r\n`))).toEqual(new Map([['a b.exe', hash], ['c', hash]]));
    for (const bad of [`${hash}  a\n${hash}  a\n`, `${hash}  dir/a\n`, `${hash}  ..\\a\n`, `${hash} a\n`, 'hello', `${hash.slice(1)}  a`]) {
      expect(readChecksumFile(Buffer.from(bad))).toBeNull();
    }
  });

  it('is recognised by name', () => {
    for (const name of ['SHA256SUMS', 'sha256sums.txt', 'checksums.txt', 'app_1.2.0_checksums.txt']) expect(isChecksumFile(name)).toBe(true);
    for (const name of ['SHA256SUMS.sig', 'mychecksums.txt', 'checksums.txt.sigstore.json', 'SHA512SUMS']) expect(isChecksumFile(name)).toBe(false);
  });
});

describe('normalizeCosignKey', () => {
  const pem = (key: KeyObject) => key.export({ format: 'pem', type: 'spki' }) as string;

  it('gives PEM and its own output the same form', () => {
    expect(normalizeCosignKey(`\n${pem(pair.publicKey).replace(/\n/g, '\r\n')} `)).toBe(ours.publicKey);
    expect(normalizeCosignKey(ours.publicKey)).toBe(ours.publicKey);
  });

  it.each([
    ['a private key', pair.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string],
    ['a private key without its header', pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')],
    ['a certificate', pem(pair.publicKey).replace(/PUBLIC KEY/g, 'CERTIFICATE')],
    ['Ed25519', pem(generateKeyPairSync('ed25519').publicKey)],
    ['P-521', pem(generateKeyPairSync('ec', { namedCurve: 'secp521r1' }).publicKey)],
    ['secp256k1', pem(generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey)],
    ['RSA 1024', pem(generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey)],
    ['RSA with exponent 3', pem(generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 3 }).publicKey)],
    ['two keys', pem(pair.publicKey) + pem(other.publicKey)],
    ['text', 'hello'],
    ['nothing', ''],
  ])('refuses %s', (_name, text) => expect(normalizeCosignKey(text)).toBeNull());
});
