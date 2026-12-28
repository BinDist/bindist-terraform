/**
 * The file a download gives when the caller does not name one.
 */

import { ApplicationFile, FileType } from '../types/entities.js';
import { isChecksumFile, isCosignBundle } from '../services/signatureVerification/cosign.js';

/** Files that only say something about other files. Their type is often MAIN, the default for unknown extensions. */
function isSignatureFile(fileName: string): boolean {
  return isCosignBundle(fileName) || isChecksumFile(fileName) || /\.(sig|asc)$/i.test(fileName);
}

/** The first MAIN file that is not a signature or checksum file; undefined only for an empty list. */
export function pickMainFile<T extends Pick<ApplicationFile, 'fileName' | 'fileType'>>(files: T[]): T | undefined {
  const content = files.filter((f) => !isSignatureFile(f.fileName));
  return content.find((f) => f.fileType === FileType.MAIN) ?? content[0] ?? files[0];
}
