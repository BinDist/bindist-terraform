import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { summarizeFileSignature } from './fileSignatureSummary.js';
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
        status: 'valid', signedBy: ['Acme B.V.'], certificateAuthority: 'Root', signingTime: '2026-01-01T00:00:00Z',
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
      signature: { status: 'valid', signedBy: ['Acme B.V.', 'Microsoft Corporation'] },
    });
    expect(summarizeFileSignature(f, true, now).signature?.entries?.[1]).toEqual({
      name: 'b.dll', status: 'valid', signedBy: 'Microsoft Corporation', reason: null,
    });
  });
});
