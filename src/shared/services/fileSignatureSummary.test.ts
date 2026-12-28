import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signingProblems, summarizeFileSignature, trustedSignerState } from './fileSignatureSummary.js';
import type { ApplicationFile } from '../types/entities.js';

const now = Date.parse('2026-12-28T12:00:00Z');
const signer = { organization: 'Acme B.V.', commonName: 'Acme', certificateFingerprint: 'aa' };
const file = (signature: object | null, extra: object = {}) =>
  ({
    createdAt: '2026-12-28T11:59:00Z',
    checksumVerified: true,
    signature: signature && {
      reason: null, signer, signingTime: '2026-01-01T00:00:00Z', verifiedAt: 'v',
      signatures: [{ signer, trustedRoot: { name: 'CN=Root, O=Some CA, C=BE', fingerprint: 'r' } }],
      ...signature,
    },
    ...extra,
  }) as unknown as ApplicationFile;

describe('summarizeFileSignature', () => {
  beforeEach(() => vi.stubEnv('SIGNATURE_CHECK_QUEUE_URL', 'https://queue'));
  afterEach(() => vi.unstubAllEnvs());

  it('tells customers only who signed a valid file', () => {
    expect(summarizeFileSignature(file({ status: 'valid' }), false, now)).toEqual({
      signature: {
        status: 'valid', type: 'authenticode', signedBy: ['Acme B.V.'], certificateAuthority: 'Root', signingTime: '2026-01-01T00:00:00Z',
      },
    });
  });

  it.each(['unsigned', 'invalid', 'untrusted', 'expired', 'weak', 'signer_mismatch', 'unchecked', 'not_pe', 'malformed'])(
    'hides %s from customers but not from admins',
    (status) => {
      expect(summarizeFileSignature(file({ status, reason: 'why' }), false, now)).toEqual({});
      expect(summarizeFileSignature(file({ status, reason: 'why' }), true, now).signature).toMatchObject({
        status, reason: 'why',
      });
    }
  );

  it('does not vouch to customers for a valid file with the wrong checksum', () => {
    const f = file({ status: 'valid' }, { checksumVerified: false });
    expect(summarizeFileSignature(f, false, now)).toEqual({});
    expect(summarizeFileSignature(f, true, now).checksumVerified).toBe(false);
  });

  it('reports a missing file to admins', () => {
    const f = { ...file(null), signature: { status: 'missing', reason: 'gone', verifiedAt: 'v' } } as ApplicationFile;
    expect(summarizeFileSignature(f, false, now)).toEqual({});
    expect(summarizeFileSignature(f, true, now)).toMatchObject({ signature: { status: 'missing' }, checksumVerified: false });
  });

  it('is pending only for admins, recent files and a configured queue', () => {
    expect(summarizeFileSignature(file(null), true, now)).toEqual({ signature: { status: 'pending', signedBy: [] } });
    expect(summarizeFileSignature(file(null), false, now)).toEqual({});
    expect(summarizeFileSignature(file(null, { createdAt: '2026-12-01T00:00:00Z' }), true, now)).toEqual({});
    vi.stubEnv('SIGNATURE_CHECK_QUEUE_URL', '');
    expect(summarizeFileSignature(file(null), true, now)).toEqual({});
  });

  it('lists every signer in an archive, and its contents to admins only', () => {
    const f = file({
      status: 'valid',
      entries: [
        { name: 'a.exe', status: 'valid', reason: null, organization: 'Acme B.V.' },
        { name: 'b.dll', status: 'valid', reason: null, organization: 'Microsoft Corporation' },
        { name: 'c.dll', status: 'valid', reason: null, organization: 'Acme B.V.' },
      ],
    });
    expect(summarizeFileSignature(f, false, now)).toEqual({
      signature: { status: 'valid', type: 'authenticode', signedBy: ['Acme B.V.', 'Microsoft Corporation'] },
    });
    expect(summarizeFileSignature(f, true, now).signature?.entries?.[1]).toEqual({
      name: 'b.dll', status: 'valid', signedBy: 'Microsoft Corporation', reason: null,
    });
  });
});

describe('signingProblems', () => {
  const since = '2026-12-01T00:00:00Z';
  const verifiedAt = '2026-12-02T00:00:00Z';
  const problems = (signature: object | null, extra: object = {}) =>
    signingProblems([file(signature && { verifiedAt, ...signature }, { fileName: 'a.exe', ...extra })], { since, hasQosKeys: false, hasCosignKeys: false }, now).map(
      (p) => p.problem
    );

  beforeEach(() => vi.stubEnv('SIGNATURE_CHECK_QUEUE_URL', 'https://queue'));
  afterEach(() => vi.unstubAllEnvs());

  it('passes valid files and files without executables', () => {
    expect(problems({ status: 'valid' })).toEqual([]);
    expect(problems({ status: 'not_pe' })).toEqual([]);
    expect(problems({ status: 'valid' }, { checksumVerified: null })).toEqual([]);
  });

  it.each(['unsigned', 'invalid', 'untrusted', 'expired', 'weak', 'signer_mismatch', 'unchecked', 'malformed', 'missing'])(
    'reports %s',
    (status) => expect(problems({ status })).toEqual([status])
  );

  it('reports files that are pending, never checked or changed', () => {
    expect(problems(null)).toEqual(['pending']);
    expect(problems(null, { createdAt: '2026-01-01T00:00:00Z' })).toEqual(['not_checked']);
    expect(problems({ status: 'valid' }, { checksumVerified: false })).toEqual(['checksum_mismatch']);
    expect(problems({ status: 'not_pe' }, { checksumVerified: false })).toEqual(['checksum_mismatch']);
  });

  it('does not accept results from before the signers changed, or without a date', () => {
    expect(problems({ status: 'valid', verifiedAt: '2026-11-30T00:00:00Z' })).toEqual(['outdated']);
    expect(problems({ status: 'valid', verifiedAt: undefined })).toEqual(['outdated']);
  });

  it('does not pass a version without files, and throws on a status it does not know', () => {
    expect(signingProblems([], { since, hasQosKeys: false, hasCosignKeys: false }, now)).toEqual([{ fileName: null, problem: 'not_checked' }]);
    expect(() => problems({ status: 'new' })).toThrow('Unknown signature status');
  });
});

describe('QOS packages', () => {
  const since = '2026-12-01T00:00:00Z';
  const qos = (status: string, extra: object = {}) =>
    file(null, {
      fileName: 'tool.tar.gz',
      signature: { type: 'qos', status, reason: 'why', signedBy: 'Acme key', keyId: 'k', verifiedAt: '2026-12-02T00:00:00Z' },
      ...extra,
    });
  const problems = (f: ApplicationFile, hasQosKeys = true) =>
    signingProblems([f], { since, hasQosKeys, hasCosignKeys: false }, now).map((p) => p.problem);

  it('shows customers the name of the key, for valid packages only', () => {
    expect(summarizeFileSignature(qos('valid'), false, now)).toEqual({
      signature: { status: 'valid', type: 'qos', signedBy: ['Acme key'] },
    });
    expect(summarizeFileSignature(qos('wrong_package'), false, now)).toEqual({});
    expect(summarizeFileSignature(qos('wrong_package'), true, now).signature).toMatchObject({ reason: 'why', type: 'qos' });
  });

  it('reports packages that did not pass', () => {
    expect(problems(qos('valid'))).toEqual([]);
    for (const status of ['unsigned', 'invalid', 'malformed', 'signer_mismatch', 'wrong_package']) {
      expect(problems(qos(status))).toEqual([status]);
    }
    expect(problems(qos('valid', { checksumVerified: false }))).toEqual(['checksum_mismatch']);
  });

  it('waits two minutes for the rest of a package', () => {
    const partial = (seconds: number) =>
      qos('unsigned', {
        createdAt: new Date(now - seconds * 1000).toISOString(),
        checksumVerified: true,
        signature: { type: 'qos', status: 'unsigned', reason: 'why', signedBy: null, keyId: null, verifiedAt: '2026-12-02T00:00:00Z', incomplete: true },
      });
    expect(problems(partial(60))).toEqual(['pending']);
    expect(problems(partial(180))).toEqual(['unsigned']);
    expect(summarizeFileSignature(partial(60), false, now)).toEqual({});
  });

  it('needs a QOS result for archives once there is a QOS key, and only then', () => {
    const plain = (fileName: string) => file({ status: 'not_pe', verifiedAt: '2026-12-02T00:00:00Z' }, { fileName });
    expect(problems(plain('tool.tar.gz'))).toEqual(['outdated']);
    expect(problems(plain('manifest.sig'))).toEqual(['outdated']);
    expect(problems(plain('readme.txt'))).toEqual([]);
    expect(problems(plain('tool.tar.gz'), false)).toEqual([]);
    expect(problems(qos('unsigned'), false)).toEqual([]);
  });

  it('reads the state from what the gateway passes on', () => {
    expect(trustedSignerState(undefined)).toBeNull();
    expect(trustedSignerState({ trustedSignersSince: since })).toEqual({ since, hasQosKeys: false, hasCosignKeys: false });
    expect(trustedSignerState({ trustedSignersSince: since, trustedSignerTypes: 'authenticode,qos' })?.hasQosKeys).toBe(true);
  });
});

describe('cosign', () => {
  const since = '2026-12-01T00:00:00Z';
  const cosign = (status: string, extra: object = {}) =>
    file(null, {
      fileName: 'app.bin',
      signature: {
        type: 'cosign', status, reason: 'why', signedBy: 'Acme key', coveredBy: 'checksums.txt',
        verifiedAt: '2026-12-02T00:00:00Z', authenticode: { status: 'not_pe', reason: null }, ...extra,
      },
    });
  const problems = (f: ApplicationFile, types = 'cosign') =>
    signingProblems([f], trustedSignerState({ trustedSignersSince: since, trustedSignerTypes: types })!, now).map((p) => p.problem);

  it('shows customers the name of the key, and admins what covers the file', () => {
    expect(summarizeFileSignature(cosign('valid'), false, now)).toEqual({
      signature: { status: 'valid', type: 'cosign', signedBy: ['Acme key'] },
    });
    expect(summarizeFileSignature(cosign('invalid'), false, now)).toEqual({});
    expect(summarizeFileSignature(cosign('invalid'), true, now).signature).toMatchObject({ reason: 'why', coveredBy: 'checksums.txt' });
  });

  it('reports files that did not pass, with and without a QOS key', () => {
    for (const types of ['cosign', 'cosign,qos', 'authenticode,cosign']) {
      expect(problems(cosign('valid'), types)).toEqual([]);
      expect(problems(cosign('not_pe'), types)).toEqual([]);
      for (const status of ['unsigned', 'invalid', 'malformed', 'signer_mismatch']) {
        expect(problems(cosign(status), types)).toEqual([status]);
      }
    }
    expect(problems(cosign('valid', { verifiedAt: '2026-11-30T00:00:00Z' }))).toEqual(['outdated']);
    expect(problems(cosign('unsigned', { incomplete: true }))).toEqual(['pending']);
  });

  it('needs a cosign result for every file once there is a cosign key', () => {
    const plain = (status: string) => file({ status, verifiedAt: '2026-12-02T00:00:00Z' }, { fileName: 'readme.txt' });
    expect(problems(plain('not_pe'))).toEqual(['outdated']);
    expect(problems(plain('valid'))).toEqual([]);
    expect(problems(plain('not_pe'), 'authenticode')).toEqual([]);
  });

  it('does not let an unsigned executable pass by removing the cosign key', () => {
    for (const status of ['unsigned', 'valid']) {
      expect(problems(cosign(status, { authenticode: { status: 'unsigned', reason: null } }), 'authenticode')).toEqual(['outdated']);
      expect(problems(cosign(status), 'authenticode')).toEqual([]);
    }
  });

  it('checks QOS archives again when only a cosign key is left', () => {
    const qos = file(null, { fileName: 'a.tar.gz', signature: { type: 'qos', status: 'valid', signedBy: 'k', verifiedAt: '2026-12-02T00:00:00Z' } });
    expect(problems(qos)).toEqual(['outdated']);
    expect(problems(cosign('valid', {}), 'cosign,qos')).toEqual([]);
  });
});
