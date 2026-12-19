/**
 * PRAGMA order when a storage connection is opened.
 *
 * The busy timeout has to be set before switching the journal mode, so opening
 * a shared database waits for another process instead of failing immediately.
 */

/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

describe('storage database PRAGMA order', () => {
  let dataDir: string;
  let originalPragma: typeof Database.prototype.pragma;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-db-pragma-order-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    originalPragma = Database.prototype.pragma;
    vi.resetModules();
  });

  afterEach(async () => {
    Database.prototype.pragma = originalPragma;
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('sets busy_timeout before switching the journal to WAL', async () => {
    const pragmas: string[] = [];
    Database.prototype.pragma = function (this: Database.Database, pragma: string, ...args: unknown[]) {
      pragmas.push(pragma);
      return (originalPragma as (...parameters: unknown[]) => unknown).call(
        this,
        pragma,
        ...args
      );
    } as typeof Database.prototype.pragma;

    const { getStorageDatabase } = await import('@/lib/database');
    await getStorageDatabase();

    const busyTimeoutIndex = pragmas.indexOf('busy_timeout = 5000');
    const journalModeIndex = pragmas.indexOf('journal_mode = WAL');

    expect(busyTimeoutIndex).toBeGreaterThanOrEqual(0);
    expect(journalModeIndex).toBeGreaterThanOrEqual(0);
    expect(busyTimeoutIndex).toBeLessThan(journalModeIndex);
  });
});
