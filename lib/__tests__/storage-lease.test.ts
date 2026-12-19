import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('storage lease renewal', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-storage-lease-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('stops the operation when another owner takes the lease', async () => {
    const { runStorageWrite, withStorageLease } = await import('@/lib/database');
    const run = withStorageLease(
      'stolen-lease',
      async (lease) => {
        await runStorageWrite((db) => {
          db.prepare('UPDATE storage_locks SET owner = ? WHERE key = ?').run(
            'other-owner',
            'stolen-lease',
          );
        });
        await lease.assertHeld();
        return 'continued';
      },
      { ttlMs: 1_000, timeoutMs: 500 },
    );

    await expect(run).rejects.toMatchObject({ code: 'STORAGE_LEASE_LOST' });
  });

  it('stops the operation when lease renewal updates no row', async () => {
    const { runStorageWrite, withStorageLease } = await import('@/lib/database');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = withStorageLease(
      'lost-renewal',
      async () => {
        await runStorageWrite((db) => {
          db.prepare('UPDATE storage_locks SET owner = ? WHERE key = ?').run(
            'other-owner',
            'lost-renewal',
          );
        });
        await gate;
        return 'continued';
      },
      { ttlMs: 30, timeoutMs: 500 },
    );

    try {
      await expect(run).rejects.toMatchObject({ code: 'STORAGE_LEASE_LOST' });
    } finally {
      release();
    }
  });

  it('keeps the lease held past its original ttl while the operation runs', async () => {
    const { withStorageLease } = await import('@/lib/database');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const holder = withStorageLease(
      'long-operation',
      async () => {
        markStarted();
        await gate;
        return 'held';
      },
      { ttlMs: 60, timeoutMs: 500 },
    );
    await started;
    await sleep(140);

    try {
      await expect(
        withStorageLease('long-operation', async () => 'second', {
          ttlMs: 60,
          timeoutMs: 80,
        }),
      ).rejects.toMatchObject({ code: 'STORAGE_LOCK_TIMEOUT' });
    } finally {
      release();
    }

    await expect(holder).resolves.toBe('held');
  });
});
