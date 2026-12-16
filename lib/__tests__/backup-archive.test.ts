import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import {
  BackupFileCountExceededError,
  BackupLimitExceededError,
  extractZipEntriesLimited,
} from '@/lib/backup-archive';

const LIMITS = {
  maxFiles: 3,
  maxEntryBytes: 1024,
  maxTotalBytes: 1536,
};

/**
 * Builds a compressed ZIP archive from text entries.
 *
 * Args:
 *   files: Entry names and their contents.
 *
 * Returns:
 *   The archive bytes.
 */
function archiveOf(files: Record<string, string>): Uint8Array {
  const zippable: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) {
    zippable[name] = strToU8(content);
  }
  return zipSync(zippable);
}

describe('extractZipEntriesLimited', () => {
  it('returns the decompressed bytes of requested entries and skips other files', async () => {
    const content = JSON.stringify([{ id: 'contact-1', name: 'Alice' }]);
    const archive = archiveOf({
      'contacts.json': content,
      'ignored.json': 'not requested',
    });

    const entries = await extractZipEntriesLimited(
      archive,
      new Set(['contacts.json']),
      LIMITS
    );

    expect(entries.get('contacts.json')?.toString('utf8')).toBe(content);
    expect(entries.has('ignored.json')).toBe(false);
  });

  it('rejects a highly compressed entry that exceeds the single-entry limit', async () => {
    const archive = archiveOf({ 'bomb.json': 'a'.repeat(64 * 1024) });

    await expect(
      extractZipEntriesLimited(archive, new Set(['bomb.json']), LIMITS)
    ).rejects.toBeInstanceOf(BackupLimitExceededError);
  });

  it('stops by actual decompressed size when the header understates the entry size', async () => {
    const archive = archiveOf({ 'bomb.json': 'a'.repeat(64 * 1024) });
    // Streaming unzip reads the local header size; forge it below the limit so
    // only the chunks coming out of the inflater can reject the entry.
    const forged = archive.slice();
    new DataView(forged.buffer, forged.byteOffset, forged.byteLength).setUint32(22, 10, true);

    await expect(
      extractZipEntriesLimited(forged, new Set(['bomb.json']), LIMITS)
    ).rejects.toBeInstanceOf(BackupLimitExceededError);
  });

  it('rejects entries whose combined size exceeds the total limit', async () => {
    const archive = archiveOf({
      'first.json': 'b'.repeat(900),
      'second.json': 'c'.repeat(900),
    });

    await expect(
      extractZipEntriesLimited(archive, new Set(['first.json', 'second.json']), LIMITS)
    ).rejects.toBeInstanceOf(BackupLimitExceededError);
  });

  it('rejects an archive with more files than allowed', async () => {
    const archive = archiveOf({
      'one.json': '1',
      'two.json': '2',
      'three.json': '3',
      'four.json': '4',
    });

    await expect(
      extractZipEntriesLimited(archive, new Set(['one.json']), LIMITS)
    ).rejects.toBeInstanceOf(BackupFileCountExceededError);
  });
});
