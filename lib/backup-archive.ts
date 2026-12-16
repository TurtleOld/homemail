import { Unzip, UnzipInflate, type UnzipFile } from 'fflate';

/** Maximum compressed upload size (10 MB). */
export const MAX_BACKUP_SIZE_BYTES = 10 * 1024 * 1024;

/** Maximum number of files allowed inside the archive. */
export const MAX_ARCHIVE_FILES = 20;

/** Maximum total uncompressed bytes extracted from the archive (50 MB). */
export const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;

/** Maximum size of a single uncompressed archive entry (10 MB). */
export const MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024;

/** Size and file-count limits applied while an archive is extracted. */
export interface ZipExtractionLimits {
  maxFiles: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
}

/** Raised when an archive entry crosses a size limit while being read. */
export class BackupLimitExceededError extends Error {
  constructor() {
    super('Backup archive is too large when decompressed');
    this.name = 'BackupLimitExceededError';
  }
}

/** Raised when an archive contains more files than its restore accepts. */
export class BackupFileCountExceededError extends Error {
  constructor() {
    super('Backup archive contains too many files');
    this.name = 'BackupFileCountExceededError';
  }
}

/**
 * Extracts the requested archive entries without ever holding more than the
 * configured amount of decompressed data in memory.
 *
 * Entries that are not requested are still counted against the file limit but
 * are never inflated. Every decompressed chunk of a requested entry is checked
 * before it is kept, so a highly compressed entry cannot be inflated in full
 * just to be rejected afterwards.
 *
 * Args:
 *   archive: Raw compressed ZIP archive.
 *   wantedNames: Entry names to extract.
 *   limits: File-count and decompressed-size limits.
 *
 * Returns:
 *   The extracted entries keyed by their archive name.
 *
 * Raises:
 *   BackupFileCountExceededError: The archive holds more files than allowed.
 *   BackupLimitExceededError: A requested entry or the total exceeds its limit.
 */
export async function extractZipEntriesLimited(
  archive: Uint8Array,
  wantedNames: ReadonlySet<string>,
  limits: ZipExtractionLimits
): Promise<Map<string, Buffer>> {
  const entries = new Map<string, Buffer>();
  let fileCount = 0;
  let totalBytes = 0;
  let declaredTotalBytes = 0;

  const unzip = new Unzip((file: UnzipFile) => {
    if (file.name.endsWith('/')) return;

    fileCount += 1;
    if (fileCount > limits.maxFiles) {
      throw new BackupFileCountExceededError();
    }
    if (!wantedNames.has(file.name)) return;

    if (typeof file.originalSize === 'number') {
      if (file.originalSize > limits.maxEntryBytes) {
        throw new BackupLimitExceededError();
      }
      declaredTotalBytes += file.originalSize;
      if (declaredTotalBytes > limits.maxTotalBytes) {
        throw new BackupLimitExceededError();
      }
    }

    const chunks: Uint8Array[] = [];
    let entrySize = 0;

    file.ondata = (error, data, final) => {
      if (error) {
        throw error;
      }
      if (data && data.byteLength > 0) {
        entrySize += data.byteLength;
        if (entrySize > limits.maxEntryBytes) {
          file.terminate();
          throw new BackupLimitExceededError();
        }
        totalBytes += data.byteLength;
        if (totalBytes > limits.maxTotalBytes) {
          file.terminate();
          throw new BackupLimitExceededError();
        }
        chunks.push(data);
      }
      if (final) {
        entries.set(file.name, Buffer.concat(chunks, entrySize));
      }
    };
    file.start();
  });

  unzip.register(UnzipInflate);
  const chunkSize = 64 * 1024;
  if (archive.byteLength === 0) {
    unzip.push(archive, true);
  } else {
    for (let offset = 0; offset < archive.byteLength; offset += chunkSize) {
      const end = Math.min(offset + chunkSize, archive.byteLength);
      unzip.push(archive.subarray(offset, end), end === archive.byteLength);
    }
  }

  return entries;
}
