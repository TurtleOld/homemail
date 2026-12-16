import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-settings-store-${process.pid}-${Date.now()}`;
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';

const accountId = 'user@example.test';

async function loadStore() {
  vi.resetModules();
  return import('@/lib/settings-store');
}

describe('settings store persistence', () => {
  beforeEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.mkdir(dataDir, { recursive: true });
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it('writes settings into homemail.db and leaves no settings JSON file', async () => {
    const store = await loadStore();

    await store.setAccountSettings(accountId, { theme: 'dark' });

    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({ theme: 'dark' });
    const entries = await fs.readdir(dataDir);
    expect(entries).toContain('homemail.db');
    expect(entries).not.toContain('.settings.json');
    expect(entries.filter((entry) => entry.endsWith('.lock'))).toEqual([]);
  });

  it('keeps the previous settings when an update fails', async () => {
    const store = await loadStore();
    await store.setAccountSettings(accountId, {
      theme: 'light',
      signature: 'old',
      signature2: 'old',
    });

    await expect(
      store.updateAccountSettings(accountId, () => {
        throw new Error('disk full');
      }),
    ).rejects.toThrow('disk full');

    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({
      theme: 'light',
      signature: 'old',
    });
  });

  it('keeps saves running after a failed update', async () => {
    const store = await loadStore();
    const otherAccountId = 'other@example.test';

    await expect(
      store.updateAccountSettings(accountId, () => {
        throw new Error('disk full');
      }),
    ).rejects.toThrow('disk full');
    await store.setAccountSettings(otherAccountId, { theme: 'light' });

    await expect(store.getAccountSettings(otherAccountId)).resolves.toMatchObject({
      theme: 'light',
    });
  });

  it('persists concurrent saves for different accounts', async () => {
    const store = await loadStore();
    const otherAccountId = 'other@example.test';

    await Promise.all([
      store.setAccountSettings(accountId, { theme: 'dark' }),
      store.setAccountSettings(otherAccountId, { theme: 'light' }),
    ]);

    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({ theme: 'dark' });
    await expect(store.getAccountSettings(otherAccountId)).resolves.toMatchObject({
      theme: 'light',
    });
  });

  it('merges concurrent updates of the same account', async () => {
    const store = await loadStore();
    await store.setAccountSettings(accountId, { theme: 'light', signature: 'old' });

    await Promise.all([
      store.updateAccountSettings(accountId, (current) => ({ ...current, theme: 'dark' })),
      store.updateAccountSettings(accountId, (current) => ({ ...current, signature: 'new' })),
    ]);

    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({
      theme: 'dark',
      signature: 'new',
    });
  });

  it('throws instead of overwriting settings it could not read', async () => {
    const store = await loadStore();
    const { runStorageWrite } = await import('@/lib/database');
    const corrupt = `{"${accountId}": {`;
    await runStorageWrite((db) => {
      db.prepare(
        'INSERT INTO account_settings (account_id, value, updated_at) VALUES (?, ?, ?)',
      ).run(accountId, corrupt, Date.now());
    });

    await expect(store.getAccountSettings(accountId)).rejects.toThrow(/settings/);
    await expect(store.setAccountSettings(accountId, { theme: 'dark' })).rejects.toThrow(/settings/);

    const stored = await runStorageWrite((db) => {
      const row = db
        .prepare('SELECT value FROM account_settings WHERE account_id = ?')
        .get(accountId) as { value: string } | undefined;
      return row?.value;
    });
    expect(stored).toBe(corrupt);
  });

  it('sees settings another process wrote without a restart', async () => {
    const store = await loadStore();
    await store.setAccountSettings(accountId, { theme: 'light' });

    vi.resetModules();
    const otherProcess = await import('@/lib/settings-store');
    await otherProcess.setAccountSettings(accountId, { theme: 'dark' });

    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({ theme: 'dark' });
  });

  it('migrates settings left at the pre-alignment location into the database', async () => {
    const legacyDir = await fs.mkdtemp(
      path.join(process.env.TMPDIR || '/tmp', 'homemail-settings-legacy-'),
    );
    const legacyFile = path.join(legacyDir, '.settings.json');
    await fs.writeFile(legacyFile, JSON.stringify({ [accountId]: { theme: 'dark' } }), 'utf-8');
    vi.spyOn(process, 'cwd').mockReturnValue(legacyDir);

    const store = await loadStore();

    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({ theme: 'dark' });
    const entries = await fs.readdir(dataDir);
    expect(entries).not.toContain('.settings.json');

    await fs.rm(legacyDir, { recursive: true, force: true });
  });

  it('keeps the data-directory settings when a legacy file also exists', async () => {
    await fs.writeFile(
      path.join(dataDir, '.settings.json'),
      JSON.stringify({ [accountId]: { theme: 'light' } }),
      'utf-8',
    );
    const legacyDir = await fs.mkdtemp(
      path.join(process.env.TMPDIR || '/tmp', 'homemail-settings-legacy-'),
    );
    await fs.writeFile(
      path.join(legacyDir, '.settings.json'),
      JSON.stringify({ [accountId]: { theme: 'dark' } }),
      'utf-8',
    );
    vi.spyOn(process, 'cwd').mockReturnValue(legacyDir);

    const store = await loadStore();

    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({ theme: 'light' });
    await expect(
      fs.access(path.join(dataDir, '.settings.json')),
    ).rejects.toThrow();

    await fs.rm(legacyDir, { recursive: true, force: true });
  });
});
