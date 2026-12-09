/**
 * Storage access for the "already sorted" message cache.
 *
 * The cache is one slot per account. The reset in settings clears the history
 * of the signed-in account only, and two accounts that happen to share a
 * message id cannot suppress each other's sorting.
 */

import { fileVersion, readStorage, storageFilePath, withStorageLock, writeStorage } from '@/lib/storage';

const PROCESSED_MESSAGES_KEY_PREFIX = 'autoSortProcessedMessages';
const MAX_PROCESSED_MESSAGES = 10_000;
const PROCESSED_MESSAGES_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Slot that held every account's ids before the cache was split. */
const LEGACY_PROCESSED_MESSAGES_KEY = PROCESSED_MESSAGES_KEY_PREFIX;

/** One account's cache as it is stored. */
export interface ProcessedMessagesCache {
  /** Time of the last reset; ids recorded before it are not written back. */
  resetAt: number;
  /** Message id to the time it was sorted. */
  ids: Record<string, number>;
}

/**
 * Builds the storage key that holds one account's processed message ids.
 *
 * Args:
 *   accountId: Account the cache belongs to.
 *
 * Returns:
 *   Storage key of the account's cache.
 */
function processedMessagesKey(accountId: string): string {
  return `${PROCESSED_MESSAGES_KEY_PREFIX}:${accountId}`;
}

/**
 * Reads the cache of one account, accepting the pre-reset-tracking shape.
 *
 * Args:
 *   accountId: Account the cache belongs to.
 *
 * Returns:
 *   The stored cache.
 */
async function readCache(accountId: string): Promise<ProcessedMessagesCache> {
  const raw = await readStorage<Record<string, unknown>>(processedMessagesKey(accountId), {});

  if (typeof raw.resetAt === 'number' && raw.ids && typeof raw.ids === 'object') {
    return { resetAt: raw.resetAt, ids: raw.ids as Record<string, number> };
  }

  return { resetAt: 0, ids: raw as Record<string, number> };
}

/**
 * Reads the cache of one account, seeding it from the pre-split shared slot
 * while the account has no slot of its own.
 *
 * Args:
 *   accountId: Account the cache belongs to.
 *
 * Returns:
 *   The account's cache, with the pre-split ids when they are all it has.
 */
async function readCacheWithLegacy(accountId: string): Promise<ProcessedMessagesCache> {
  const stored = await readCache(accountId);

  if (Object.keys(stored.ids).length > 0) {
    return stored;
  }

  if ((await fileVersion(storageFilePath(processedMessagesKey(accountId)))) !== '') {
    return stored;
  }

  const legacy = await readStorage<Record<string, number>>(LEGACY_PROCESSED_MESSAGES_KEY, {});
  return { resetAt: 0, ids: legacy };
}

/**
 * Reads the processed message ids of one account.
 *
 * Until the account has its own slot, the pre-split shared slot is used as the
 * starting point. Otherwise the first run after the upgrade would treat the
 * whole mailbox as unsorted and apply the rules to old mail again.
 *
 * Args:
 *   accountId: Account the cache belongs to.
 *
 * Returns:
 *   The account's cache.
 */
export async function loadProcessedMessages(accountId: string): Promise<ProcessedMessagesCache> {
  return readCacheWithLegacy(accountId);
}

/**
 * Merges ids this run sorted into the account's cache and drops aged ones.
 *
 * The read happens inside the lock, so entries written by a concurrent run are
 * kept, and the first write of an account carries the pre-split ids over
 * instead of dropping them. An id recorded before a reset that happened
 * meanwhile is dropped: the operator asked for those messages to be sorted
 * again, and writing the id back would silently undo the reset.
 *
 * Args:
 *   accountId: Account the cache belongs to.
 *   newIds: Ids this run processed, keyed by message id.
 */
export async function flushProcessedMessages(
  accountId: string,
  newIds: Record<string, number>,
): Promise<void> {
  const key = processedMessagesKey(accountId);

  await withStorageLock(key, async () => {
    const stored = await readCacheWithLegacy(accountId);
    const cutoff = Date.now() - PROCESSED_MESSAGES_TTL_MS;

    const cleaned: Record<string, number> = {};
    for (const [messageId, timestamp] of Object.entries(stored.ids)) {
      if (timestamp > cutoff) {
        cleaned[messageId] = timestamp;
      }
    }
    for (const [messageId, timestamp] of Object.entries(newIds)) {
      if (timestamp > cutoff && timestamp > stored.resetAt) {
        cleaned[messageId] = timestamp;
      }
    }

    const capped = Object.entries(cleaned)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_PROCESSED_MESSAGES);
    await writeStorage(key, { resetAt: stored.resetAt, ids: Object.fromEntries(capped) });
  });
}

/**
 * Forgets every message this account has already sorted.
 *
 * Args:
 *   accountId: Account whose cache is cleared.
 */
export async function clearProcessedMessages(accountId: string): Promise<void> {
  const key = processedMessagesKey(accountId);
  await withStorageLock(key, async () => {
    await writeStorage(key, { resetAt: Date.now(), ids: {} });
  });
}
