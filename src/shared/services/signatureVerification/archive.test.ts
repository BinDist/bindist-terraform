/** ZIP archives. The signed-content cases need SIGNVERIFY_SAMPLES; see signatureVerification.test.ts. */

import { randomBytes } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { crc32, deflateRawSync } from 'zlib';
import { bufferSource, ByteSource, SourceReadError, verifyFileSignature, verifyPeSignature } from './index.js';

/** Minimal unsigned PE32. */
function pe(size = 1024): Buffer {
  const b = Buffer.alloc(size);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x80, 0x3c);
  b.write('PE\0\0', 0x80, 'latin1');
  b.writeUInt16LE(224, 0x80 + 20);
  b.writeUInt16LE(0x10b, 0x80 + 24);
  b.writeUInt32LE(16, 0x80 + 24 + 92);
  return b;
}

interface Item {
  name: string;
  data: Buffer;
  store?: boolean;
  method?: number;
  flags?: number;
  localName?: string;
  /** Lie about the uncompressed size. */
  size?: number;
  packed?: Buffer;
}

function zip(items: Item[], { prefix = Buffer.alloc(0), count = items.length } = {}): Buffer {
  const parts: Buffer[] = [prefix];
  const central: Buffer[] = [];
  let offset = 0;
  for (const it of items) {
    const data = it.packed ?? (it.store ? it.data : deflateRawSync(it.data));
    const local = Buffer.from(it.localName ?? it.name);
    const name = Buffer.from(it.name);
    const common = Buffer.alloc(22);
    common.writeUInt16LE(it.flags ?? 0x0800, 0);
    common.writeUInt16LE(it.method ?? (it.store ? 0 : 8), 2);
    common.writeUInt32LE(crc32(it.data), 8);
    common.writeUInt32LE(data.length, 12);
    common.writeUInt32LE(it.size ?? it.data.length, 16);
    const lh = Buffer.concat([Buffer.from('504b03041400', 'hex'), common, Buffer.alloc(2)]);
    lh.writeUInt16LE(local.length, 26);
    const ch = Buffer.concat([Buffer.from('504b010214001400', 'hex'), common, Buffer.alloc(16)]);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    parts.push(lh, local, data);
    central.push(ch, name);
    offset += lh.length + local.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

const verify = (b: Buffer, options = {}) => verifyFileSignature(bufferSource(b), options);
const text = { name: 'readme.txt', data: Buffer.from('hello world') };

describe('ZIP archives', () => {
  it('ignores archives without executables', async () => {
    const r = await verify(zip([text, { name: 'fake.exe', data: Buffer.from('not a program') }]));
    expect(r).toMatchObject({ status: 'not_pe', entries: [] });
    expect((await verify(zip([]))).status).toBe('not_pe');
    expect((await verify(Buffer.from('plain text'))).entries).toBeUndefined();
  });

  it('finds executables by content, stored and deflated', async () => {
    const r = await verify(zip([text, { name: 'a.dat', data: pe() }, { name: 'dir/b.dll', data: pe(300_000), store: true }]));
    expect(r.status).toBe('unsigned');
    expect(r.entries?.map((e) => [e.name, e.status])).toEqual([['a.dat', 'unsigned'], ['dir/b.dll', 'unsigned']]);
    expect(r.reason).toBe('2 of 2 files failed: a.dat (unsigned), dir/b.dll (unsigned)');
  });

  it('finds executables hidden behind empty deflate blocks', async () => {
    const empty = Buffer.from('000000ffff', 'hex');
    const packed = Buffer.concat([...Array(5000).fill(empty), deflateRawSync(pe())]);
    expect((await verify(zip([{ name: 'a.exe', data: pe(), packed }]))).status).toBe('unsigned');
  });

  it('reports what it cannot examine', async () => {
    for (const item of [
      { name: 'inner.zip', data: Buffer.from('not an archive') },
      { name: 'lib.jar', data: zip([text]), method: 14 },
      { name: 'secret.txt', data: Buffer.from('x'), flags: 0x0801 },
      { name: 'a.exe', data: pe(), method: 14 },
    ]) {
      expect((await verify(zip([text, item]))).status, item.name).toBe('unchecked');
    }
    expect((await verify(zip([{ name: 'a.txt', data: Buffer.from('x'), method: 14 }]))).status).toBe('not_pe');
  });

  it('looks into archives inside the archive, whatever their name', async () => {
    const jar = zip([text, { name: 'native/a.dll', data: pe() }]);
    for (const name of ['lib/a.jar', 'a.zip', 'a.dat']) {
      for (const store of [true, false]) {
        const r = await verify(zip([text, { name, data: jar, store }]));
        expect(r.status, name).toBe('unsigned');
        expect(r.entries?.map((e) => e.name)).toEqual([`${name} > native/a.dll`]);
      }
    }
    expect((await verify(zip([{ name: 'a.zip', data: zip([text]) }, { name: 'b.zip', data: zip([]) }]))).status).toBe('not_pe');
  });

  it('opens three levels and reports what is deeper', async () => {
    const wrap = (data: Buffer, times: number): Buffer =>
      times === 0 ? data : wrap(zip([{ name: `l${times}.jar`, data, store: times % 2 === 0 }]), times - 1);
    const jar = zip([{ name: 'a.dll', data: pe() }]);
    const three = await verify(wrap(jar, 3));
    expect(three.entries).toMatchObject([{ name: 'l1.jar > l2.jar > l3.jar > a.dll', status: 'unsigned' }]);
    expect((await verify(wrap(jar, 4))).status).toBe('unchecked');
  });

  it('streams large archives inside the archive', async () => {
    const filler = { name: 'filler.bin', data: randomBytes(40 * 1024 * 1024), store: true };
    const jar = zip([{ name: 'a.dll', data: pe() }, filler, { name: 'b.dll', data: pe(20 * 1024 * 1024) }]);
    const b = zip([{ name: 'big.jar', data: jar }]);
    const r = await verify(b);
    expect(r.entries?.map((e) => [e.name, e.status])).toEqual([
      ['big.jar > a.dll', 'unsigned'],
      ['big.jar > b.dll', 'unsigned'],
    ]);
    const limited = await verify(b, { limits: { maxNestedBytes: 100 * 1024 * 1024 } });
    expect(limited.entries?.map((e) => [e.name, e.status])).toEqual([['big.jar', 'unchecked']]);
  });

  it('reports damaged and oversized archives inside the archive', async () => {
    const jar = zip([text, { name: 'b.txt', data: Buffer.from('b') }]);
    const wrong = zip([text], { count: 2 });
    expect((await verify(zip([{ name: 'a.jar', data: wrong }]))).status).toBe('malformed');
    expect((await verify(zip([{ name: 'a.jar', data: jar }]), { limits: { maxNestedEntries: 1 } })).status).toBe('unchecked');
    const many = zip([{ name: 'a.jar', data: zip([{ name: 'a.exe', data: pe() }, { name: 'b.exe', data: pe() }]) }]);
    expect((await verify(many, { limits: { maxExecutables: 1 } })).status).toBe('unchecked');
  });

  it('allows names that differ only in case, except for executables', async () => {
    const x = Buffer.from('x');
    expect((await verify(zip([{ name: 'a/A.class', data: x }, { name: 'a/a.class', data: x }]))).status).toBe('not_pe');
    expect((await verify(zip([{ name: 'a/a.class', data: x }, { name: 'a/a.class', data: x }]))).status).toBe('malformed');
    for (const items of [
      [{ name: 'a.dll', data: pe() }, { name: 'A.dll', data: x }],
      [{ name: 'a.dll', data: x }, { name: 'A.dll', data: pe() }],
    ]) {
      expect((await verify(zip(items))).status).toBe('malformed');
    }
  });

  it('enforces its limits', async () => {
    const two = zip([{ name: 'a.exe', data: pe() }, { name: 'b.exe', data: pe() }]);
    expect((await verify(two, { limits: { maxExecutables: 1 } })).status).toBe('unchecked');
    expect((await verify(two, { limits: { maxEntries: 1 } })).status).toBe('malformed');
    const r = await verify(two, { limits: { maxExecutableBytes: 1500 } });
    expect(r.entries?.map((e) => e.status)).toEqual(['unsigned', 'unchecked']);
  });

  it('refuses archives that tools could read differently', async () => {
    const exe = { name: 'a.exe', data: pe() };
    const cases: Record<string, Buffer> = {
      'duplicate names': zip([exe, { ...exe, name: 'A.EXE' }]),
      'slash variants': zip([{ ...exe, name: 'd/a.exe' }, { ...exe, name: 'd\\a.exe' }]),
      'local name differs': zip([{ ...exe, name: 'a.txt', localName: 'a.exe' }]),
      'prepended data': zip([exe], { prefix: Buffer.from('junk') }),
      'wrong count': zip([exe, text], { count: 1 }),
    };
    for (const [name, b] of Object.entries(cases)) {
      expect((await verify(b)).status, name).toBe('malformed');
    }
  });

  it('refuses overlapping files', async () => {
    const b = zip([{ name: 'a.exe', data: pe(), store: true }, { name: 'b.exe', data: pe(), store: true }]);
    b.writeUInt32LE(0, b.lastIndexOf(Buffer.from('504b0102', 'hex')) + 42);
    expect((await verify(b)).status).toBe('malformed');
  });

  it('refuses damaged data', async () => {
    const packed = deflateRawSync(pe());
    const cut = await verify(zip([{ name: 'a.exe', data: pe(), packed: packed.subarray(0, 8) }]));
    expect(cut.status).toBe('malformed');
  });

  it('passes read failures on instead of blaming the file', async () => {
    // Incompressible, with its (invalid) signature at the end, so it is streamed in several reads.
    const big = Buffer.concat([pe(), randomBytes(9_000_000)]);
    big.writeUInt32LE(big.length - 64, 0x80 + 24 + 96 + 32);
    big.writeUInt32LE(64, 0x80 + 24 + 96 + 36);
    const b = zip([{ name: 'a.exe', data: big }]);
    const counting = (allowed: number) => {
      const src = {
        size: b.length,
        reads: 0,
        read: async (o: number, n: number) => {
          if (src.reads++ >= allowed) throw new Error('connection reset');
          return b.subarray(o, o + n);
        },
      };
      return src;
    };
    const complete = counting(Infinity);
    expect((await verifyFileSignature(complete)).status).toBe('malformed');
    expect(complete.reads).toBeGreaterThan(5);
    for (let allowed = 0; allowed < complete.reads; allowed++) {
      await expect(verifyFileSignature(counting(allowed)), `after ${allowed}`).rejects.toThrow(SourceReadError);
    }
    const inJar = zip([{ name: 'a.jar', data: zip([{ name: 'a.exe', data: pe(), store: true }]) }]);
    for (let allowed = 0; allowed < 2; allowed++) {
      let reads = 0;
      const src: ByteSource = {
        size: inJar.length,
        read: async (o, n) => {
          if (o < 100 && reads++ >= allowed) throw new Error('connection reset');
          return inJar.subarray(o, Math.min(o + n, o < 100 ? o + 64 : inJar.length));
        },
      };
      await expect(verifyFileSignature(src), `nested, after ${allowed}`).rejects.toThrow(SourceReadError);
    }
    const dead: ByteSource = { size: 1024, read: () => Promise.reject(new Error('connection reset')) };
    await expect(verifyPeSignature(dead)).rejects.toThrow(SourceReadError);
  });
});

const SAMPLE = process.env.SIGNVERIFY_SAMPLES ? path.join(process.env.SIGNVERIFY_SAMPLES, 'npp-GUP.exe') : '';

describe.skipIf(!SAMPLE || !existsSync(SAMPLE))('signed files in a ZIP', () => {
  const exe = () => readFileSync(SAMPLE);
  const org = process.env.SIGNVERIFY_NPP_ORG ?? 'NOTEPAD++';
  const both = () => [{ name: 'a.exe', data: exe() }, { name: 'b.exe', data: exe(), store: true }];

  it('is valid when every executable is', async () => {
    const r = await verify(zip([text, ...both()]), { trustedSigners: [{ organization: org }] });
    expect(r).toMatchObject({ status: 'valid', reason: null, signer: { organization: org } });
    expect(r.entries).toHaveLength(2);
    expect(r.signatures).toHaveLength(1);
  });

  it('takes the worst status', async () => {
    const bad = exe();
    bad[5000] ^= 1;
    expect((await verify(zip([...both(), { name: 'c.exe', data: pe() }]))).status).toBe('unsigned');
    expect((await verify(zip([...both(), { name: 'c.exe', data: pe() }, { name: 'd.exe', data: bad }]))).status).toBe('invalid');
    expect((await verify(zip(both()), { trustedSigners: [{ organization: 'Acme' }] })).status).toBe('signer_mismatch');
  });

  it('refuses a signed file whose archived size is wrong', async () => {
    const longer = Buffer.concat([exe(), Buffer.from('extra')]);
    const r = await verify(zip([{ name: 'a.exe', data: exe(), packed: deflateRawSync(longer) }]));
    expect(r.status).toBe('malformed');
  });
});
