/**
 * Whether a stored file is still the one that was checked after its upload.
 *
 * A pre-signed upload URL keeps working for 30 minutes, so a file can be
 * replaced after its check, even when its version is already enabled. Downloads
 * therefore compare the ETag in storage with the one recorded by the check.
 */

import type { ApplicationFile } from '../types/entities.js';
import { getFileETag, getFileKey } from './multiTenantS3Service.js';

export const FILE_CHANGED_CODE = 'FILE_CHANGED';
export const FILE_CHANGED_MESSAGE =
  'This file cannot be downloaded because it is no longer the file that was checked after the upload';

/** True for files without a recorded check, as there is nothing to compare. */
export async function isUnchangedSinceCheck(
  bucketName: string,
  applicationId: string,
  version: string,
  file: Pick<ApplicationFile, 'fileId' | 'fileName' | 'signature'>
): Promise<boolean> {
  const checked = file.signature as { etag?: string } | null | undefined;
  if (!checked?.etag) {
    return true;
  }
  const key = getFileKey(applicationId, version, file.fileName, file.fileId);
  return (await getFileETag(bucketName, key)) === checked.etag;
}
