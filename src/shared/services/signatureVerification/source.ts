/**
 * Byte sources: random access to a file that may live in memory, in object
 * storage or inside an archive.
 */

export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Buffer>;
}

export function bufferSource(buf: Buffer): ByteSource {
  return {
    size: buf.length,
    read: async (offset, length) => buf.subarray(offset, Math.min(offset + length, buf.length)),
  };
}

/** The file itself is damaged or inconsistent. Retrying cannot help. */
export class FileFormatError extends Error {}

/**
 * The bytes could not be fetched. Says nothing about the file, so it must reach
 * the caller (who can retry) and never be reported as a malformed file.
 */
export class SourceReadError extends Error {
  constructor(cause: unknown) {
    super(`Could not read file: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'SourceReadError';
  }
}

/** Marks failed reads as SourceReadError, so it cannot be mistaken for a parse error. */
export function guardedSource(src: ByteSource): ByteSource {
  return {
    size: src.size,
    async read(offset, length) {
      try {
        return await src.read(offset, length);
      } catch (err) {
        throw err instanceof SourceReadError || err instanceof FileFormatError ? err : new SourceReadError(err);
      }
    },
  };
}

/** Serves small reads from one read-ahead window, so neighbouring ones share a request. */
export function windowedSource(src: ByteSource, windowSize: number): ByteSource {
  let start = 0;
  let data: Buffer = Buffer.alloc(0);
  return {
    size: src.size,
    async read(offset, length) {
      if (length > windowSize) {
        return src.read(offset, length);
      }
      const end = Math.min(offset + length, src.size);
      if (offset < start || end > start + data.length) {
        data = await src.read(offset, Math.min(windowSize, src.size - offset));
        start = offset;
      }
      return data.subarray(offset - start, end - start);
    },
  };
}
