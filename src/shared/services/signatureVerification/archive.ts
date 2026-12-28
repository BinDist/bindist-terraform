/**
 * Authenticode verification for files that may be a ZIP archive.
 *
 * Every Windows executable in the archive is found by its contents, not its
 * extension, and verified on its own. The archive is `valid` only when all of
 * them are. Contents that cannot be examined count against it (`unchecked`)
 * rather than being ignored.
 *
 * Archives inside the archive are not opened. Self-extracting executables are
 * PE files and are verified as such, on the outer file.
 */

import {
  result, SignatureCheck, SignatureStatus, SignatureVerificationResult, verifyPeSignature, VerifyOptions,
} from './index.js';
import { ByteSource, guardedSource, windowedSource } from './source.js';
import {
  EntrySource, entrySource, locateEntry, METHOD_DEFLATE, METHOD_STORED, peekEntry, readZipDirectory, ZipEntry, ZipFormatError,
} from './zip.js';

export interface ArchiveEntryResult {
  name: string;
  status: SignatureStatus;
  reason: string | null;
  organization: string | null;
}

export interface ArchiveLimits {
  /** Files of any kind. */
  maxEntries: number;
  maxExecutables: number;
  /** Uncompressed bytes of all executables together. */
  maxExecutableBytes: number;
}

const DEFAULT_LIMITS: ArchiveLimits = {
  maxEntries: 20_000,
  maxExecutables: 500,
  maxExecutableBytes: 2 * 1024 * 1024 * 1024,
};
const READ_WINDOW = 4 * 1024 * 1024;
/** Results are stored with the file, so what an archive can put in them is bounded. */
const MAX_NAME = 260;
const MAX_SIGNATURES_KEPT = 20;
const EXECUTABLE_NAME = /\.(exe|dll|sys|ocx|scr|cpl|efi)$/i;

/** Worst first. An archive takes the status of its worst file. */
const SEVERITY: SignatureStatus[] = [
  'malformed', 'invalid', 'untrusted', 'expired', 'weak', 'signer_mismatch', 'unsigned', 'unchecked', 'valid',
];

type Examined = { entry: ArchiveEntryResult; signatures: SignatureCheck[] };

function unchecked(entry: ZipEntry, reason: string): Examined {
  return { entry: { name: entry.name.slice(0, MAX_NAME), status: 'unchecked', reason, organization: null }, signatures: [] };
}

/** Returns null for files that are not Windows executables. */
async function examine(
  src: ByteSource,
  entry: ZipEntry,
  options: VerifyOptions,
  budget: { bytes: number }
): Promise<Examined | null> {
  if (entry.size === 0) {
    return null;
  }
  if (/\.zip$/i.test(entry.name)) {
    return unchecked(entry, 'Archives inside archives are not opened');
  }
  if (entry.encrypted) {
    return unchecked(entry, 'Encrypted');
  }
  if (entry.method !== METHOD_STORED && entry.method !== METHOD_DEFLATE) {
    // Without the contents only the name is left to judge by.
    return EXECUTABLE_NAME.test(entry.name)
      ? unchecked(entry, `Unsupported compression method ${entry.method}`)
      : null;
  }
  const start = await peekEntry(src, entry, 2);
  if (start && start.toString('latin1') !== 'MZ') {
    return null;
  }
  if (entry.size > budget.bytes) {
    return unchecked(entry, 'The archive holds more executable data than can be checked');
  }
  budget.bytes -= entry.size;

  let r: SignatureVerificationResult;
  let contents: EntrySource | undefined;
  try {
    contents = entrySource(src, entry);
    r = await verifyPeSignature(contents, options);
  } catch (err) {
    if (!(err instanceof ZipFormatError)) {
      throw err;
    }
    r = result('malformed', err.message, options.now ?? new Date());
  } finally {
    await contents?.close();
  }
  if (r.status === 'not_pe') {
    return null;
  }
  return {
    entry: {
      name: entry.name.slice(0, MAX_NAME),
      status: r.status,
      reason: r.reason,
      organization: r.signer?.organization?.slice(0, MAX_NAME) ?? null,
    },
    signatures: r.signatures,
  };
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
  const src = windowedSource(guardedSource(raw), READ_WINDOW);
  const examined: Examined[] = [];
  try {
    const directory = await readZipDirectory(src, limits.maxEntries);
    if (!directory) {
      return null;
    }
    const budget = { bytes: limits.maxExecutableBytes };
    for (const item of directory) {
      const found = await examine(src, await locateEntry(src, item), options, budget);
      if (found) {
        examined.push(found);
      }
      if (examined.length > limits.maxExecutables) {
        return result('unchecked', `Archive holds more than ${limits.maxExecutables} executables`, now, { entries: [] });
      }
    }
  } catch (err) {
    if (err instanceof ZipFormatError) {
      return result('malformed', err.message, now, { entries: [] });
    }
    throw err;
  }

  const entries = examined.map((e) => e.entry);
  if (entries.length === 0) {
    return result('not_pe', 'No Windows executables in the archive', now, { entries });
  }

  // One signature per certificate: enough to show who signed the contents.
  const signatures = new Map<string, SignatureCheck>();
  for (const check of examined.flatMap((e) => e.signatures)) {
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
