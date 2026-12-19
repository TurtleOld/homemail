import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsSync from 'node:fs';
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

  it('creates the data directory owner-only even under a permissive umask', async () => {
    const nestedDataDir = path.join(dataDir, 'nested-data');
    process.env.DATA_DIR = nestedDataDir;

    const { readStorage } = await import('@/lib/storage');
    await readStorage('settings:account-1', null);

    const stats = await fs.stat(nestedDataDir);
    expect(stats.mode & 0o777).toBe(0o700);
  });

  it('keeps the database write-ahead log and shared memory files owner-only', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('settings:account-1', { locale: 'ru' });

    for (const suffix of ['-wal', '-shm']) {
      const stats = await fs.stat(path.join(dataDir, `homemail.db${suffix}`));
      expect(stats.mode & 0o777).toBe(0o600);
    }
  });

  it('tightens sidecar files left world-readable by an older install', async () => {
    const { readStorage } = await import('@/lib/storage');
    await readStorage('settings:account-1', null);
    const walPath = path.join(dataDir, 'homemail.db-wal');
    const shmPath = path.join(dataDir, 'homemail.db-shm');
    await fs.chmod(walPath, 0o644);
    await fs.chmod(shmPath, 0o644);
    vi.resetModules();

    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('settings:account-1', { locale: 'en' });

    expect((await fs.stat(walPath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(shmPath)).mode & 0o777).toBe(0o600);
  });

  it('rejects a symlink database path without changing the target permissions', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-storage-symlink-test-'));
    try {
      const targetPath = path.join(outsideDir, 'target.db');
      await fs.writeFile(targetPath, 'not-a-database');
      await fs.chmod(targetPath, 0o644);
      await fs.symlink(targetPath, path.join(dataDir, 'homemail.db'));

      const { readStorage } = await import('@/lib/storage');
      await expect(readStorage('settings:account-1', null)).rejects.toThrow(/symlink/i);
      expect((await fs.stat(targetPath)).mode & 0o777).toBe(0o644);
      await expect(fs.readFile(targetPath, 'utf-8')).resolves.toBe('not-a-database');
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('fails startup when the database permissions cannot be tightened', async () => {
    const { readStorage } = await import('@/lib/storage');
    await readStorage('settings:account-1', null);
    const dbPath = path.join(dataDir, 'homemail.db');
    await fs.chmod(dbPath, 0o644);
    vi.resetModules();
    const realChmodSync = fsSync.chmodSync.bind(fsSync);
    const chmodSpy = vi.spyOn(fsSync, 'chmodSync').mockImplementation(((filePath: unknown, mode: unknown) => {
      if (String(filePath) === dbPath) {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      return realChmodSync(
        filePath as Parameters<typeof fsSync.chmodSync>[0],
        mode as Parameters<typeof fsSync.chmodSync>[1],
      );
    }) as typeof fsSync.chmodSync);

    try {
      const { readStorage: readAgain } = await import('@/lib/storage');
      await expect(readAgain('settings:account-1', null)).rejects.toThrow(/permissions/i);
    } finally {
      chmodSpy.mockRestore();
    }
  });

  it('fails startup when the data directory permissions cannot be tightened', async () => {
    await fs.chmod(dataDir, 0o755);
    const realChmodSync = fsSync.chmodSync.bind(fsSync);
    const chmodSpy = vi.spyOn(fsSync, 'chmodSync').mockImplementation(((filePath: unknown, mode: unknown) => {
      if (String(filePath) === dataDir) {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      return realChmodSync(
        filePath as Parameters<typeof fsSync.chmodSync>[0],
        mode as Parameters<typeof fsSync.chmodSync>[1],
      );
    }) as typeof fsSync.chmodSync);

    try {
      const { readStorage } = await import('@/lib/storage');
      await expect(readStorage('settings:account-1', null)).rejects.toThrow(/permissions/i);
    } finally {
      chmodSpy.mockRestore();
    }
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
