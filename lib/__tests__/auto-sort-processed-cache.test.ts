/**
 * The "already sorted" cache is per account: clearing one account must not
 * wipe another, and a flush must not drop ids written by a concurrent run.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Storage key the cache keeps one account's ids under.
 *
 * Args:
 *   accountId: Account the cache belongs to.
 *
 * Returns:
 *   Storage key of that account.
 */
function cacheKey(accountId: string): string {
  return `autoSortProcessedMessages:${accountId}`;
}

describe('auto-sort processed message cache', () => {
  let root: string;
  let dataDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-processed-cache-test-'));
    dataDir = path.join(root, 'storage');
    process.env.DATA_DIR = dataDir;
    vi.resetModules();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('keeps one storage slot per account', async () => {
    const { flushProcessedMessages, loadProcessedMessages } =
      await import('@/lib/auto-sort-processed-cache');
    const now = Date.now();

    await flushProcessedMessages('account-1', { 'msg-1': now });
    await flushProcessedMessages('account-2', { 'msg-2': now });

    expect(Object.keys((await loadProcessedMessages('account-1')).ids)).toEqual(['msg-1']);
    expect(Object.keys((await loadProcessedMessages('account-2')).ids)).toEqual(['msg-2']);
    const { hasStorageSlot } = await import('@/lib/storage');
    await expect(hasStorageSlot(cacheKey('account-1'))).resolves.toBe(true);
    await expect(hasStorageSlot(cacheKey('account-2'))).resolves.toBe(true);
    const entries = await fs.readdir(dataDir);
    expect(entries).toContain('homemail.db');
    expect(entries.filter((entry) => entry.endsWith('.json'))).toEqual([]);
  });

  it('clears only the cache of the account it is given', async () => {
    const { clearProcessedMessages, flushProcessedMessages, loadProcessedMessages } =
      await import('@/lib/auto-sort-processed-cache');
    const now = Date.now();
    await flushProcessedMessages('account-1', { 'msg-1': now });
    await flushProcessedMessages('account-2', { 'msg-2': now });

    await clearProcessedMessages('account-1');

    expect((await loadProcessedMessages('account-1')).ids).toEqual({});
    expect(Object.keys((await loadProcessedMessages('account-2')).ids)).toEqual(['msg-2']);
  });

  it('keeps ids another run wrote while this one was scanning', async () => {
    const { flushProcessedMessages, loadProcessedMessages } = await import('@/lib/auto-sort-processed-cache');
    const { writeStorage } = await import('@/lib/storage');
    const now = Date.now();
    await flushProcessedMessages('account-1', { first: now });

    const cached = await loadProcessedMessages('account-1');
    await writeStorage(cacheKey('account-1'), { resetAt: cached.resetAt, ids: { ...cached.ids, foreign: now } });
    await flushProcessedMessages('account-1', { second: now });

    expect(Object.keys((await loadProcessedMessages('account-1')).ids).sort()).toEqual([
      'first',
      'foreign',
      'second',
    ]);
  });

  it('drops ids older than the retention window', async () => {
    const { flushProcessedMessages, loadProcessedMessages } = await import('@/lib/auto-sort-processed-cache');
    const { writeStorage } = await import('@/lib/storage');
    const now = Date.now();
    await writeStorage(cacheKey('account-1'), { resetAt: 0, ids: { aged: now - 31 * DAY_MS } });

    await flushProcessedMessages('account-1', { fresh: now });

    expect(Object.keys((await loadProcessedMessages('account-1')).ids)).toEqual(['fresh']);
  });

  it('starts from the pre-split slot and stops once the account has its own', async () => {
    const { clearProcessedMessages, loadProcessedMessages } = await import('@/lib/auto-sort-processed-cache');
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('autoSortProcessedMessages', { 'legacy-msg': Date.now() });

    expect(Object.keys((await loadProcessedMessages('account-1')).ids)).toEqual(['legacy-msg']);

    await clearProcessedMessages('account-1');

    expect((await loadProcessedMessages('account-1')).ids).toEqual({});
  });

  it('carries the pre-split ids into the account slot on the first write', async () => {
    const { flushProcessedMessages, loadProcessedMessages } = await import('@/lib/auto-sort-processed-cache');
    const { writeStorage } = await import('@/lib/storage');
    const now = Date.now();
    await writeStorage('autoSortProcessedMessages', { 'legacy-msg': now });

    await flushProcessedMessages('account-1', { 'new-msg': now });

    expect(Object.keys((await loadProcessedMessages('account-1')).ids).sort()).toEqual([
      'legacy-msg',
      'new-msg',
    ]);
  });

  it('does not write back an id that was sorted before a reset', async () => {
    const { clearProcessedMessages, flushProcessedMessages, loadProcessedMessages } =
      await import('@/lib/auto-sort-processed-cache');
    const sortedBeforeReset = Date.now();

    await clearProcessedMessages('account-1');
    // The scan that loaded the cache before the reset finishes afterwards.
    await flushProcessedMessages('account-1', { 'sorted-before-reset': sortedBeforeReset });

    expect((await loadProcessedMessages('account-1')).ids).toEqual({});
  });

  it('keeps an id that was sorted after a reset', async () => {
    const { clearProcessedMessages, flushProcessedMessages, loadProcessedMessages } =
      await import('@/lib/auto-sort-processed-cache');

    await clearProcessedMessages('account-1');
    const sortedAfterReset = Date.now() + 1;
    await flushProcessedMessages('account-1', { 'sorted-after-reset': sortedAfterReset });

    expect(Object.keys((await loadProcessedMessages('account-1')).ids)).toEqual(['sorted-after-reset']);
  });
});
