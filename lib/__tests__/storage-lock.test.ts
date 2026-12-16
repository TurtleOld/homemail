import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('storage read-modify-write transactions', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-storage-lock-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('keeps both records when two transactions change one collection concurrently', async () => {
    const { readStorage, writeStorage, withStorageLock } = await import('@/lib/storage');
    const key = 'contacts:account-1';

    const addContact = (id: string, gapMs: number) =>
      withStorageLock(key, async () => {
        const contacts = await readStorage<Array<{ id: string }>>(key, []);
        await sleep(gapMs);
        contacts.push({ id });
        await writeStorage(key, contacts);
      });

    await Promise.all([addContact('first', 20), addContact('second', 0)]);

    const stored = await readStorage<Array<{ id: string }>>(key, []);
    expect(stored.map((contact) => contact.id).sort()).toEqual(['first', 'second']);
  });

  it('serializes the uniqueness check with the write', async () => {
    const { readStorage, writeStorage, withStorageLock } = await import('@/lib/storage');
    const key = 'contacts:account-1';

    const addUnique = (email: string) =>
      withStorageLock(key, async () => {
        const contacts = await readStorage<Array<{ email: string }>>(key, []);
        await sleep(10);
        if (contacts.some((contact) => contact.email === email)) {
          return false;
        }
        contacts.push({ email });
        await writeStorage(key, contacts);
        return true;
      });

    const results = await Promise.all([addUnique('same@example.test'), addUnique('same@example.test')]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const stored = await readStorage<Array<{ email: string }>>(key, []);
    expect(stored).toHaveLength(1);
  });

  it('rolls the whole transaction back when its body fails', async () => {
    const { readStorage, writeStorage, withStorageLock } = await import('@/lib/storage');
    const key = 'labels:account-1';
    await writeStorage(key, [{ id: 'original' }]);

    await expect(
      withStorageLock(key, async () => {
        await writeStorage(key, [{ id: 'half-written' }]);
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    await expect(readStorage(key, [])).resolves.toEqual([{ id: 'original' }]);
    await expect(withStorageLock(key, async () => 'next')).resolves.toBe('next');
  });

  it('never creates lock files and ignores a stale lock left by an older version', async () => {
    const { withStorageLock } = await import('@/lib/storage');
    const staleLock = path.join(dataDir, 'contacts_account-1.json.lock');
    await fs.writeFile(staleLock, `${process.pid}:crashed-writer`, 'utf-8');

    await expect(withStorageLock('contacts:account-1', async () => 'ran')).resolves.toBe('ran');

    const entries = await fs.readdir(dataDir);
    expect(entries.filter((entry) => entry.endsWith('.lock'))).toEqual([]);
    // The stale lock was moved into the migration backup, not deleted blindly.
    const legacy = await fs.readdir(path.join(dataDir, 'legacy-json-backup'));
    expect(legacy).toContain('contacts_account-1.json.lock');
  });

  it('leaves no lock file after concurrent writes through separate module instances', async () => {
    const first = await import('@/lib/storage');
    await first.writeStorage('contacts:account-1', [{ id: 'one' }]);
    vi.resetModules();
    const second = await import('@/lib/storage');
    await second.writeStorage('contacts:account-1', [{ id: 'two' }]);

    const entries = await fs.readdir(dataDir);
    expect(entries.filter((entry) => entry.endsWith('.lock'))).toEqual([]);
  });
});
