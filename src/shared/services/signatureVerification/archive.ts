/**
 * Authenticode verification for files that may be a ZIP archive.
 *
 * Every Windows executable in the archive is found by its contents, not its
 * extension, and verified on its own. The archive is `valid` only when all of
 * them are. Contents that cannot be examined count against it (`unchecked`)
 * rather than being ignored.
 *
 * ZIP archives inside the archive (.jar, .nupkg, ... are ZIP files too) are
 * recognised by their contents as well, and opened a few levels deep. Other
 * archive formats are not opened. Self-extracting executables are PE files and
 * are verified as such, on the outer file.
 */

import {
  result, SignatureCheck, SignatureStatus, SignatureVerificationResult, verifyPeSignature, VerifyOptions,
} from './index.js';
import { bufferSource, ByteSource, guardedSource, windowedSource } from './source.js';
import {
  EntrySource, entrySource, locateEntry, METHOD_DEFLATE, METHOD_STORED, peekEntry, readZipDirectory, ZipEntry, ZipFormatError,
  ZipLimitError,
} from './zip.js';

export interface ArchiveEntryResult {
  name: string;
  status: SignatureStatus;
  reason: string | null;
  organization: string | null;
}

export interface ArchiveLimits {
  /** Files of any kind in the archive itself. */
  maxEntries: number;
  /** Files of any kind in all archives inside it together. */
  maxNestedEntries: number;
  /** Bytes decompressed to look into archives inside it, counting repeated passes. */
  maxNestedBytes: number;
  maxExecutables: number;
  /** Uncompressed bytes of all executables together. */
  maxExecutableBytes: number;
}

const DEFAULT_LIMITS: ArchiveLimits = {
  maxEntries: 20_000,
  maxNestedEntries: 100_000,
  maxNestedBytes: 4 * 1024 * 1024 * 1024,
  maxExecutables: 500,
  maxExecutableBytes: 2 * 1024 * 1024 * 1024,
};
const READ_WINDOW = 4 * 1024 * 1024;
/** Enough for a library with a DLL (3) in an application's JAR (2) in a ZIP (1). */
const MAX_DEPTH = 3;
/** A compressed archive is read about this often: its end, its directory, its files. */
const NESTED_PASSES = 3;
/** Up to these sizes, nested files are kept in memory instead of decompressed several times. */
const MAX_BUFFERED_ARCHIVE = 32 * 1024 * 1024;
const MAX_BUFFERED_EXECUTABLE = 16 * 1024 * 1024;
/** Results are stored with the file, so what an archive can put in them is bounded. */
const MAX_NAME = 260;
const MAX_SIGNATURES_KEPT = 20;
const EXECUTABLE_NAME = /\.(exe|dll|sys|ocx|scr|cpl|efi)$/i;
const ARCHIVE_NAME = /\.(zip|jar|war|ear)$/i;
/** Start of a ZIP file, and of an empty one. */
const ZIP_START = ['PK\x03\x04', 'PK\x05\x06'];

/** Worst first. An archive takes the status of its worst file. */
const SEVERITY: SignatureStatus[] = [
  'malformed', 'invalid', 'untrusted', 'expired', 'weak', 'signer_mismatch', 'unsigned', 'unchecked', 'valid',
];

type Examined = { entry: ArchiveEntryResult; signatures: SignatureCheck[] };

class TooManyExecutables extends Error {}

/** One run over an archive and everything in it. */
class ArchiveScan {
  readonly found: Examined[] = [];
  private executableBytes: number;
  private nestedBytes: number;
  private nestedEntries: number;

  constructor(
    private readonly options: VerifyOptions,
    private readonly limits: ArchiveLimits
  ) {
    this.executableBytes = limits.maxExecutableBytes;
    this.nestedBytes = limits.maxNestedBytes;
    this.nestedEntries = limits.maxNestedEntries;
  }

  /** Returns false when the source is not a ZIP archive. `path` holds the names of the archives around it. */
  async run(src: ByteSource, path: string[] = []): Promise<boolean> {
    const nested = path.length > 0;
    const directory = await readZipDirectory(src, nested ? this.nestedEntries : this.limits.maxEntries);
    if (!directory) {
      return false;
    }
    if (nested) {
      this.nestedEntries -= directory.length;
    }
    const sameOnWindows = new Map<string, number>();
    const folded = (name: string): string => name.replace(/\\/g, '/').toLowerCase();
    for (const { name } of directory) {
      sameOnWindows.set(folded(name), (sameOnWindows.get(folded(name)) ?? 0) + 1);
    }

    for (const item of directory) {
      if (nested && this.nestedBytes <= 0) {
        throw new ZipLimitError('The archives inside take too much work to check');
      }
      const before = this.found.length;
      await this.examine(src, await locateEntry(src, item), path);
      if (this.found.length > before && sameOnWindows.get(folded(item.name))! > 1) {
        throw new ZipFormatError('Archive holds several files with the same name');
      }
    }
    return true;
  }

  private add(name: string, status: SignatureStatus, reason: string | null, r?: SignatureVerificationResult): void {
    this.found.push({
      entry: {
        name: name.slice(0, MAX_NAME),
        status,
        reason,
        organization: r?.signer?.organization?.slice(0, MAX_NAME) ?? null,
      },
      signatures: r?.signatures ?? [],
    });
    if (this.found.length > this.limits.maxExecutables) {
      throw new TooManyExecutables();
    }
  }

  private open(src: ByteSource, entry: ZipEntry, metered: boolean): EntrySource {
    return entrySource(src, entry, undefined, undefined, metered ? (n) => (this.nestedBytes -= n) : undefined);
  }

  /** Adds nothing for files that are neither Windows executables nor archives. */
  private async examine(src: ByteSource, entry: ZipEntry, path: string[]): Promise<void> {
    const name = [...path, entry.name].join(' > ');
    if (entry.size === 0) {
      return;
    }
    if (entry.encrypted) {
      return this.add(name, 'unchecked', 'Encrypted');
    }
    if (entry.method !== METHOD_STORED && entry.method !== METHOD_DEFLATE) {
      // Without the contents only the name is left to judge by.
      if (EXECUTABLE_NAME.test(entry.name) || ARCHIVE_NAME.test(entry.name)) {
        this.add(name, 'unchecked', `Unsupported compression method ${entry.method}`);
      }
      return;
    }
    const start = (await peekEntry(src, entry, 4))?.toString('latin1');
    if (start !== undefined && !start.startsWith('MZ')) {
      if (ZIP_START.includes(start) || ARCHIVE_NAME.test(entry.name)) {
        await this.examineArchive(src, entry, path, name);
      }
      return;
    }
    await this.examineExecutable(src, entry, path.length > 0, name);
  }

  private async examineExecutable(src: ByteSource, entry: ZipEntry, nested: boolean, name: string): Promise<void> {
    if (entry.size > this.executableBytes) {
      return this.add(name, 'unchecked', 'The archive holds more executable data than can be checked');
    }
    this.executableBytes -= entry.size;

    let r: SignatureVerificationResult;
    let contents: EntrySource | undefined;
    try {
      contents = this.open(src, entry, nested);
      const file =
        nested && entry.size <= MAX_BUFFERED_EXECUTABLE ? bufferSource(await contents.read(0, entry.size)) : contents;
      r = await verifyPeSignature(file, this.options);
    } catch (err) {
      if (!(err instanceof ZipFormatError)) {
        throw err;
      }
      r = result('malformed', err.message, this.options.now ?? new Date());
    } finally {
      await contents?.close();
    }
    if (r.status !== 'not_pe') {
      this.add(name, r.status, r.reason, r);
    }
  }

  private async examineArchive(src: ByteSource, entry: ZipEntry, path: string[], name: string): Promise<void> {
    if (path.length >= MAX_DEPTH) {
      return this.add(name, 'unchecked', `Archives more than ${MAX_DEPTH} levels deep are not opened`);
    }
    if (entry.method === METHOD_DEFLATE && entry.size * NESTED_PASSES > this.nestedBytes) {
      return this.add(name, 'unchecked', 'The archives inside take too much work to check');
    }
    let contents: EntrySource | undefined;
    try {
      contents = this.open(src, entry, true);
      const file =
        entry.size <= MAX_BUFFERED_ARCHIVE
          ? bufferSource(await contents.read(0, entry.size))
          : windowedSource(contents, READ_WINDOW);
      const isArchive = await this.run(file, [...path, entry.name]);
      if (!isArchive && ARCHIVE_NAME.test(entry.name)) {
        this.add(name, 'unchecked', 'Not a readable archive');
      }
    } catch (err) {
      if (!(err instanceof ZipFormatError)) {
        throw err;
      }
      this.add(name, err instanceof ZipLimitError ? 'unchecked' : 'malformed', err.message);
    } finally {
      await contents?.close();
    }
  }
}

function summarize(failed: ArchiveEntryResult[], total: number): string {
  const shown = failed.slice(0, 3).map((e) => `${e.name} (${e.status})`).join(', ');
  const more = failed.length > 3 ? ` and ${failed.length - 3} more` : '';
  return `${failed.length} of ${total} files failed: ${shown}${more}`;
}

/** Returns null when the file is not a ZIP archive. */
async function verifyZip(
  raw: ByteSource,
  options: VerifyOptions,
  limits: ArchiveLimits
): Promise<SignatureVerificationResult | null> {
  const now = options.now ?? new Date();
  const scan = new ArchiveScan(options, limits);
  try {
    if (!(await scan.run(windowedSource(guardedSource(raw), READ_WINDOW)))) {
      return null;
    }
  } catch (err) {
    if (err instanceof TooManyExecutables) {
      return result('unchecked', `Archive holds more than ${limits.maxExecutables} executables`, now, { entries: [] });
    }
    if (err instanceof ZipFormatError) {
      return result('malformed', err.message, now, { entries: [] });
    }
    throw err;
  }

  const entries = scan.found.map((e) => e.entry);
  if (entries.length === 0) {
    return result('not_pe', 'No Windows executables in the archive', now, { entries });
  }

  // One signature per certificate: enough to show who signed the contents.
  const signatures = new Map<string, SignatureCheck>();
  for (const check of scan.found.flatMap((e) => e.signatures)) {
    const key = check.signer?.certificateFingerprint;
    if (key && check.intact && !signatures.has(key) && signatures.size < MAX_SIGNATURES_KEPT) {
      signatures.set(key, check);
    }
  }
  const failed = entries.filter((e) => e.status !== 'valid');
  const status = SEVERITY.find((s) => entries.some((e) => e.status === s))!;
  const kept = [...signatures.values()];
  return result(status, failed.length > 0 ? summarize(failed, entries.length) : null, now, {
    signer: kept[0]?.signer ?? null,
    signatures: kept,
    entries,
  });
}

/** Verify a Windows executable, or every Windows executable in a ZIP archive. */
export async function verifyFileSignature(
  src: ByteSource,
  options: VerifyOptions & { limits?: Partial<ArchiveLimits> } = {}
): Promise<SignatureVerificationResult> {
  const direct = await verifyPeSignature(src, options);
  if (direct.status !== 'not_pe') {
    return direct;
  }
  return (await verifyZip(src, options, { ...DEFAULT_LIMITS, ...options.limits })) ?? direct;
}
