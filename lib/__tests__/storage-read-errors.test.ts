import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('storage read failures', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-storage-read-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'x'.repeat(32);
    vi.resetModules();
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  async function insertRawSlot(key: string, value: string, encrypted = 0): Promise<void> {
    const { runStorageWrite } = await import('@/lib/database');
    await runStorageWrite((db) => {
      db.prepare(
        'INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, ?, ?)',
      ).run(key, value, encrypted, Date.now());
    });
  }

  async function rawSlotValue(key: string): Promise<string> {
    const { runStorageRead } = await import('@/lib/database');
    return runStorageRead((db) => {
      const row = db.prepare('SELECT value FROM storage_slots WHERE key = ?').get(key) as
        | { value: string }
        | undefined;
      return row?.value ?? '';
    });
  }

  it('returns the default value only when the slot does not exist', async () => {
    const { readStorage, readEncryptedStorage } = await import('@/lib/storage');

    await expect(readStorage('contacts:account-1', [])).resolves.toEqual([]);
    await expect(readEncryptedStorage('contacts:account-1', [])).resolves.toEqual([]);
  });

  it('throws instead of returning the default for corrupt JSON', async () => {
    const corrupt = '[{"id":"keep"';
    await insertRawSlot('contacts:account-1', corrupt);

    const { readStorage } = await import('@/lib/storage');

    await expect(readStorage('contacts:account-1', [])).rejects.toThrow(/contacts:account-1/);
    await expect(rawSlotValue('contacts:account-1')).resolves.toBe(corrupt);
  });

  it('throws for an encrypted slot that no longer decrypts', async () => {
    const unreadable = 'not-a-valid-encrypted-payload';
    await insertRawSlot('contacts:account-1', unreadable, 1);

    const { readEncryptedStorage } = await import('@/lib/storage');

    await expect(readEncryptedStorage('contacts:account-1', [])).rejects.toThrow(
      /contacts:account-1/,
    );
    await expect(rawSlotValue('contacts:account-1')).resolves.toBe(unreadable);
  });

  it('round-trips encrypted slots without exposing plaintext in the row', async () => {
    const { readEncryptedStorage, writeEncryptedStorage } = await import('@/lib/storage');

    await writeEncryptedStorage('oauth-states', { state: 'secret-value' });

    const stored = await rawSlotValue('oauth-states');
    expect(stored).not.toContain('secret-value');
    await expect(readEncryptedStorage('oauth-states', {})).resolves.toEqual({
      state: 'secret-value',
    });
  });
});
