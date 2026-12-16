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

  it('creates the database only for its owner even under a permissive umask', async () => {
    const { readStorage } = await import('@/lib/storage');
    await readStorage('settings:account-1', null);

    const stats = await fs.stat(path.join(dataDir, 'homemail.db'));
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it('keeps the database owner-only after storage writes', async () => {
    const { writeStorage } = await import('@/lib/storage');

    await writeStorage('settings:account-1', { locale: 'ru' });

    const stats = await fs.stat(path.join(dataDir, 'homemail.db'));
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it('keeps the database owner-only after encrypted writes', async () => {
    const { writeEncryptedStorage } = await import('@/lib/storage');

    await writeEncryptedStorage('oauth-tokens', { accessToken: 'marker' });

    const stats = await fs.stat(path.join(dataDir, 'homemail.db'));
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it('tightens a database left world-readable by an older install', async () => {
    const { readStorage } = await import('@/lib/storage');
    await readStorage('settings:account-1', null);
    const dbPath = path.join(dataDir, 'homemail.db');
    await fs.chmod(dbPath, 0o644);
    vi.resetModules();

    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('settings:account-1', { locale: 'en' });

    const stats = await fs.stat(dbPath);
    expect(stats.mode & 0o777).toBe(0o600);
  });
});
