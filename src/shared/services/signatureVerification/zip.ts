/**
 * Minimal ZIP reader for untrusted archives.
 *
 * Lists the central directory, which is what Windows and other unzip tools
 * extract from, and exposes entries as ByteSources without holding them in
 * memory. Archives that different tools could read differently (names that
 * disagree, duplicate names, overlapping entries) are refused: otherwise a file
 * could be checked under one reading and extracted under another.
 */

import { Readable, pipeline } from 'stream';
import { createInflateRaw } from 'zlib';
import { ByteSource, FileFormatError, SourceReadError } from './source.js';

export class ZipFormatError extends FileFormatError {
  constructor(message: string) {
    super(message);
    this.name = 'ZipFormatError';
  }
}

/** Too large to examine, as opposed to damaged. */
export class ZipLimitError extends ZipFormatError {}

export interface ZipEntry {
  name: string;
  /** Compression method: 0 stored, 8 deflate; anything else cannot be read here. */
  method: number;
  encrypted: boolean;
  compressedSize: number;
  size: number;
  dataOffset: number;
}

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const EOCD64_SIG = 0x06064b50;
const EOCD64_LOCATOR_SIG = 0x07064b50;
const EOCD_SIZE = 22;
const MAX_CENTRAL_DIRECTORY = 16 * 1024 * 1024;
const COMPRESSED_CHUNK = 4 * 1024 * 1024;
const OUTPUT_CHUNK = 256 * 1024;
export const METHOD_STORED = 0;
export const METHOD_DEFLATE = 8;

async function readExact(src: ByteSource, offset: number, length: number): Promise<Buffer> {
  if (offset < 0 || offset + length > src.size) {
    throw new ZipFormatError('Archive is truncated');
  }
  const b = await src.read(offset, length);
  if (b.length !== length) {
    throw new SourceReadError(new Error('short read'));
  }
  return b;
}

function readUInt64(b: Buffer, offset: number): number {
  const v = b.readBigUInt64LE(offset);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipFormatError('Archive declares an impossible size');
  }
  return Number(v);
}

interface Directory {
  offset: number;
  size: number;
  count: number;
}

/** Returns null when the file has no end-of-central-directory record, i.e. is not a ZIP. */
async function findDirectory(src: ByteSource): Promise<Directory | null> {
  const tailLength = Math.min(src.size, EOCD_SIZE + 0xffff);
  if (tailLength < EOCD_SIZE) {
    return null;
  }
  const tailStart = src.size - tailLength;
  const tail = await readExact(src, tailStart, tailLength);
  let at = -1;
  for (let i = tail.length - EOCD_SIZE; i >= 0; i--) {
    // The comment must run to the end of the file, or this is not the real record.
    if (tail.readUInt32LE(i) === EOCD_SIG && i + EOCD_SIZE + tail.readUInt16LE(i + 20) === tail.length) {
      at = i;
      break;
    }
  }
  if (at < 0) {
    return null;
  }

  const eocdOffset = tailStart + at;
  const dir: Directory = {
    count: tail.readUInt16LE(at + 10),
    size: tail.readUInt32LE(at + 12),
    offset: tail.readUInt32LE(at + 16),
  };
  if (tail.readUInt16LE(at + 4) !== 0 && tail.readUInt16LE(at + 4) !== 0xffff) {
    throw new ZipFormatError('Multi-part archives are not supported');
  }

  let directoryEnd = eocdOffset;
  if (dir.count === 0xffff || dir.size === 0xffffffff || dir.offset === 0xffffffff) {
    const locator = await readExact(src, eocdOffset - 20, 20);
    if (locator.readUInt32LE(0) === EOCD64_LOCATOR_SIG) {
      directoryEnd = readUInt64(locator, 8);
      const eocd64 = await readExact(src, directoryEnd, 56);
      if (eocd64.readUInt32LE(0) !== EOCD64_SIG) {
        throw new ZipFormatError('Invalid ZIP64 record');
      }
      dir.count = readUInt64(eocd64, 32);
      dir.size = readUInt64(eocd64, 40);
      dir.offset = readUInt64(eocd64, 48);
    }
  }
  // Also refuses data prepended to the archive, whose offsets tools interpret differently.
  if (dir.offset + dir.size !== directoryEnd) {
    throw new ZipFormatError('Central directory is not where the archive says it is');
  }
  return dir;
}

interface CentralEntry extends Omit<ZipEntry, 'dataOffset'> {
  rawName: Buffer;
  headerOffset: number;
}

/** ZIP64 extra field: holds, in this order, only the values that overflowed. */
function applyZip64(entry: CentralEntry, extra: Buffer): void {
  let at = 0;
  while (at + 4 <= extra.length) {
    const id = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    const field = extra.subarray(at + 4, at + 4 + length);
    if (id === 0x0001) {
      let pos = 0;
      const next = (): number => {
        if (pos + 8 > field.length) {
          throw new ZipFormatError('Invalid ZIP64 field');
        }
        pos += 8;
        return readUInt64(field, pos - 8);
      };
      if (entry.size === 0xffffffff) entry.size = next();
      if (entry.compressedSize === 0xffffffff) entry.compressedSize = next();
      if (entry.headerOffset === 0xffffffff) entry.headerOffset = next();
      return;
    }
    at += 4 + length;
  }
}

function parseDirectory(b: Buffer, count: number): CentralEntry[] {
  const entries: CentralEntry[] = [];
  let at = 0;
  while (at < b.length) {
    if (at + 46 > b.length || b.readUInt32LE(at) !== CENTRAL_SIG) {
      throw new ZipFormatError('Invalid central directory');
    }
    const flags = b.readUInt16LE(at + 8);
    const nameEnd = at + 46 + b.readUInt16LE(at + 28);
    const extraEnd = nameEnd + b.readUInt16LE(at + 30);
    const end = extraEnd + b.readUInt16LE(at + 32);
    if (end > b.length) {
      throw new ZipFormatError('Invalid central directory');
    }
    const rawName = b.subarray(at + 46, nameEnd);
    const entry: CentralEntry = {
      rawName,
      name: rawName.toString(flags & 0x0800 ? 'utf8' : 'latin1'),
      method: b.readUInt16LE(at + 10),
      encrypted: (flags & 0x0001) !== 0,
      compressedSize: b.readUInt32LE(at + 20),
      size: b.readUInt32LE(at + 24),
      headerOffset: b.readUInt32LE(at + 42),
    };
    applyZip64(entry, b.subarray(nameEnd, extraEnd));
    entries.push(entry);
    at = end;
  }
  if (entries.length !== count) {
    throw new ZipFormatError('Central directory does not hold the declared number of files');
  }
  return entries;
}

/** Entries in file order, or null when the file is not a ZIP. Local headers are read by locateEntry. */
export async function readZipDirectory(src: ByteSource, maxEntries: number): Promise<CentralEntry[] | null> {
  const dir = await findDirectory(src);
  if (!dir) {
    return null;
  }
  if (dir.count > maxEntries) {
    throw new ZipLimitError(`Archive holds ${dir.count} files; at most ${maxEntries} can be checked`);
  }
  if (dir.size > MAX_CENTRAL_DIRECTORY) {
    throw new ZipLimitError('Central directory is implausibly large');
  }
  const entries = parseDirectory(await readExact(src, dir.offset, dir.size), dir.count);

  // Names that differ only in case are left to the caller: Java archives legitimately have them.
  const names = new Set(entries.map((e) => e.name.replace(/\\/g, '/')));
  if (names.size !== entries.length) {
    throw new ZipFormatError('Archive holds several files with the same name');
  }

  entries.sort((a, b) => a.headerOffset - b.headerOffset);
  entries.forEach((e, i) => {
    const limit = i + 1 < entries.length ? entries[i + 1].headerOffset : dir.offset;
    if (e.headerOffset + 30 + e.rawName.length + e.compressedSize > limit) {
      throw new ZipFormatError('Files in the archive overlap');
    }
  });
  return entries;
}

/** Check the local header against the central directory and find where the data starts. */
export async function locateEntry(src: ByteSource, entry: CentralEntry): Promise<ZipEntry> {
  const header = await readExact(src, entry.headerOffset, 30 + entry.rawName.length);
  if (
    header.readUInt32LE(0) !== LOCAL_SIG ||
    header.readUInt16LE(8) !== entry.method ||
    header.readUInt16LE(26) !== entry.rawName.length ||
    !header.subarray(30).equals(entry.rawName)
  ) {
    throw new ZipFormatError(`File header of ${entry.name} contradicts the central directory`);
  }
  const { name, method, encrypted, compressedSize, size } = entry;
  const dataOffset = entry.headerOffset + 30 + entry.rawName.length + header.readUInt16LE(28);
  return { name, method, encrypted, compressedSize, size, dataOffset };
}

/** First bytes of an entry, or null when they cannot be determined from a short prefix. */
export async function peekEntry(src: ByteSource, entry: ZipEntry, length: number): Promise<Buffer | null> {
  const contents = entrySource(src, entry, 4096, 4096);
  const wanted = Math.min(length, entry.size);
  try {
    return await contents.read(0, wanted);
  } catch (err) {
    if (err instanceof ZipFormatError) {
      return null;
    }
    throw err;
  } finally {
    await contents.close();
  }
}

/** An entry's contents. Close it when done: a decompressor holds native memory. */
export interface EntrySource extends ByteSource {
  close(): Promise<void>;
}

/** Contents of a stored or deflated entry. The chunk sizes trade memory for fewer reads. */
export function entrySource(
  src: ByteSource,
  entry: ZipEntry,
  compressedChunk = COMPRESSED_CHUNK,
  outputChunk = OUTPUT_CHUNK,
  /** Told how much was decompressed, which can be many times the entry's size. */
  onOutput: (bytes: number) => void = () => undefined
): EntrySource {
  switch (entry.method) {
    case METHOD_STORED:
      if (entry.compressedSize !== entry.size) {
        throw new ZipFormatError('Stored file has two different sizes');
      }
      return {
        size: entry.size,
        read: (offset, length) => {
          if (offset + length > entry.size) {
            throw new ZipFormatError('Read beyond the end of the file');
          }
          return readExact(src, entry.dataOffset + offset, length);
        },
        close: async () => undefined,
      };
    case METHOD_DEFLATE:
      return new InflatedSource(src, entry, compressedChunk, outputChunk, onOutput);
    default:
      throw new ZipFormatError(`Unsupported compression method ${entry.method}`);
  }
}

/**
 * Deflate has no random access: reads run forward through the stream, and a
 * read behind the current position starts it again. Verifying a PE file needs
 * two passes, and memory use does not depend on the file's size.
 */
class InflatedSource implements EntrySource {
  readonly size: number;
  private output: AsyncIterator<Buffer> | null = null;
  private pending: Buffer = Buffer.alloc(0);
  private position = 0;

  constructor(
    private readonly src: ByteSource,
    private readonly entry: ZipEntry,
    private readonly chunkSize: number,
    private readonly outputChunk: number,
    private readonly onOutput: (bytes: number) => void
  ) {
    this.size = entry.size;
  }

  private async *compressed(): AsyncGenerator<Buffer> {
    const { dataOffset, compressedSize } = this.entry;
    for (let at = 0; at < compressedSize; at += this.chunkSize) {
      yield await readExact(this.src, dataOffset + at, Math.min(this.chunkSize, compressedSize - at));
    }
  }

  private async next(): Promise<Buffer | null> {
    try {
      const { value, done } = await this.output!.next();
      if (done) {
        return null;
      }
      this.onOutput(value.length);
      return value;
    } catch (err) {
      if ((err as { code?: string }).code?.startsWith('Z_')) {
        throw new ZipFormatError(`Damaged compressed data: ${(err as Error).message}`);
      }
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.output?.return?.();
    this.output = null;
  }

  async read(offset: number, length: number): Promise<Buffer> {
    if (offset + length > this.size) {
      throw new ZipFormatError('Read beyond the end of the file');
    }
    if (!this.output || offset < this.position) {
      await this.close();
      const inflate = createInflateRaw({ chunkSize: this.outputChunk });
      // Errors surface through the iterator below.
      pipeline(Readable.from(this.compressed(), { objectMode: false, highWaterMark: 1 }), inflate, () => undefined);
      this.output = inflate[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      this.pending = Buffer.alloc(0);
      this.position = 0;
    }

    const parts: Buffer[] = [];
    let missing = length;
    while (missing > 0) {
      if (this.pending.length === 0) {
        const chunk = await this.next();
        if (!chunk) {
          throw new ZipFormatError('File is shorter than the archive says');
        }
        this.pending = chunk;
      }
      const skip = Math.min(offset - this.position, this.pending.length);
      if (skip > 0) {
        this.pending = this.pending.subarray(skip);
        this.position += skip;
        continue;
      }
      const part = this.pending.subarray(0, missing);
      parts.push(part);
      this.pending = this.pending.subarray(part.length);
      this.position += part.length;
      offset += part.length;
      missing -= part.length;
    }

    // Data past the declared size would be extracted by some tools but was never checked.
    if (this.position === this.size && (this.pending.length > 0 || (await this.next()))) {
      throw new ZipFormatError('File is longer than the archive says');
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }
}
