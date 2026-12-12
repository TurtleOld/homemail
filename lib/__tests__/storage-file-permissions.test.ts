import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('storage file permissions', () => {
  let dataDir: string;
  let originalUmask: number;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-storage-perms-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    originalUmask = process.umask(0);
    vi.resetModules();
  });

  afterEach(async () => {
    process.umask(originalUmask);
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
    delete process.env.SESSION_SECRET;
  });

  it('creates a file only the owner can read even under a permissive umask', async () => {
    const { atomicWriteFile } = await import('@/lib/storage');
    const filePath = path.join(dataDir, 'sessions.json');

    await atomicWriteFile(filePath, '{"session":"marker"}');

    const stats = await fs.stat(filePath);
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it('keeps storage slots owner-only through writeStorage', async () => {
    const { writeStorage, storageFilePath } = await import('@/lib/storage');
    const key = 'settings_account-1';

    await writeStorage(key, { locale: 'ru' });

    const stats = await fs.stat(storageFilePath(key));
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it('keeps encrypted storage slots owner-only through writeEncryptedStorage', async () => {
    const { writeEncryptedStorage, storageFilePath } = await import('@/lib/storage');
    const key = 'oauth_tokens';

    await writeEncryptedStorage(key, { accessToken: 'marker' });

    const stats = await fs.stat(storageFilePath(key));
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it('replaces an existing world-readable slot with an owner-only one', async () => {
    const { writeStorage, storageFilePath } = await import('@/lib/storage');
    const key = 'contacts_account-1';
    const filePath = storageFilePath(key);
    await fs.writeFile(filePath, '[]', { mode: 0o644 });

    await writeStorage(key, [{ id: 'contact-1' }]);

    const stats = await fs.stat(filePath);
    expect(stats.mode & 0o777).toBe(0o600);
  });
});
