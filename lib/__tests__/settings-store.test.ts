import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-settings-store-${process.pid}-${Date.now()}`;
process.env.DATA_DIR = dataDir;

const settingsFile = path.join(dataDir, '.settings.json');
const accountId = 'user@example.test';

async function loadStore() {
  vi.resetModules();
  return import('@/lib/settings-store');
}

async function readSettingsFile() {
  return JSON.parse(await fs.readFile(settingsFile, 'utf-8'));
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

  it('writes through a temporary file and leaves no temporary file behind', async () => {
    const store = await loadStore();

    await store.setAccountSettings(accountId, { theme: 'dark' });

    expect(await readSettingsFile()).toEqual({ [accountId]: { theme: 'dark' } });
    expect(await fs.readdir(dataDir)).toEqual(['.settings.json']);
  });

  it('keeps the previous file and cache when the write fails', async () => {
    const previous = { accountId, theme: 'light', signature: 'old' };
    await fs.writeFile(settingsFile, JSON.stringify({ [accountId]: previous }, null, 2), 'utf-8');

    const store = await loadStore();
    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({ theme: 'light' });

    vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));

    await expect(store.setAccountSettings(accountId, { theme: 'dark' })).rejects.toThrow('disk full');

    expect(await store.getAccountSettings(accountId)).toMatchObject({ theme: 'light', signature: 'old' });
    expect(await readSettingsFile()).toMatchObject({ [accountId]: { theme: 'light', signature: 'old' } });
  });

  it('serializes concurrent saves for different accounts', async () => {
    const store = await loadStore();
    const otherAccountId = 'other@example.test';
    const realWriteFile = fs.writeFile.bind(fs);
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let writeCalls = 0;

    vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      writeCalls += 1;
      if (writeCalls === 1) {
        markFirstStarted();
        await firstGate;
      }
      return (realWriteFile as (...params: typeof args) => Promise<void>)(...args);
    });

    const first = store.setAccountSettings(accountId, { theme: 'dark' });
    await firstStarted;
    const second = store.setAccountSettings(otherAccountId, { theme: 'light' });

    // Let every queued task and I/O callback run; a serialized implementation
    // keeps the second write waiting on the first, so the count stays at one.
    await new Promise((resolve) => setImmediate(resolve));
    expect(writeCalls).toBe(1);

    releaseFirst();
    await Promise.all([first, second]);

    expect(await readSettingsFile()).toEqual({
      [accountId]: { theme: 'dark' },
      [otherAccountId]: { theme: 'light' },
    });
    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({ theme: 'dark' });
    await expect(store.getAccountSettings(otherAccountId)).resolves.toMatchObject({ theme: 'light' });
  });

  it('keeps the save queue running after a failed write', async () => {
    const store = await loadStore();
    const otherAccountId = 'other@example.test';

    vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));

    await expect(store.setAccountSettings(accountId, { theme: 'dark' })).rejects.toThrow('disk full');
    await store.setAccountSettings(otherAccountId, { theme: 'light' });

    expect(await readSettingsFile()).toEqual({ [otherAccountId]: { theme: 'light' } });
    await expect(store.getAccountSettings(otherAccountId)).resolves.toMatchObject({ theme: 'light' });
  });

  it('merges concurrent updates of the same account', async () => {
    const store = await loadStore();
    await store.setAccountSettings(accountId, { theme: 'light', signature: 'old' });

    await Promise.all([
      store.updateAccountSettings(accountId, (current) => ({ ...current, theme: 'dark' })),
      store.updateAccountSettings(accountId, (current) => ({ ...current, signature: 'new' })),
    ]);

    expect(await readSettingsFile()).toMatchObject({
      [accountId]: { theme: 'dark', signature: 'new' },
    });
  });

  it('throws instead of overwriting settings it could not read', async () => {
    const corrupt = `{"${accountId}": {`;
    await fs.writeFile(settingsFile, corrupt, 'utf-8');

    const store = await loadStore();

    await expect(store.getAccountSettings(accountId)).rejects.toThrow(/settings/);
    await expect(store.setAccountSettings(accountId, { theme: 'dark' })).rejects.toThrow(/settings/);
    expect(await fs.readFile(settingsFile, 'utf-8')).toBe(corrupt);
  });

  it('sees settings another process wrote without a restart', async () => {
    const store = await loadStore();
    await store.setAccountSettings(accountId, { theme: 'light' });

    const { atomicWriteFile } = await import('@/lib/storage');
    await atomicWriteFile(settingsFile, JSON.stringify({ [accountId]: { theme: 'dark' } }, null, 2));

    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({ theme: 'dark' });
  });

  it('moves settings left at the pre-alignment location into DATA_DIR', async () => {
    const legacyDir = await fs.mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'homemail-settings-legacy-'));
    const legacyFile = path.join(legacyDir, '.settings.json');
    await fs.writeFile(legacyFile, JSON.stringify({ [accountId]: { theme: 'dark' } }), 'utf-8');
    vi.spyOn(process, 'cwd').mockReturnValue(legacyDir);

    const store = await loadStore();

    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({ theme: 'dark' });
    expect(await readSettingsFile()).toMatchObject({ [accountId]: { theme: 'dark' } });

    await fs.rm(legacyDir, { recursive: true, force: true });
  });

  it('keeps the data-directory file when a legacy file also exists', async () => {
    await fs.writeFile(settingsFile, JSON.stringify({ [accountId]: { theme: 'light' } }), 'utf-8');
    const legacyDir = await fs.mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'homemail-settings-legacy-'));
    await fs.writeFile(
      path.join(legacyDir, '.settings.json'),
      JSON.stringify({ [accountId]: { theme: 'dark' } }),
      'utf-8'
    );
    vi.spyOn(process, 'cwd').mockReturnValue(legacyDir);

    const store = await loadStore();

    await expect(store.getAccountSettings(accountId)).resolves.toMatchObject({ theme: 'light' });
    expect(await readSettingsFile()).toMatchObject({ [accountId]: { theme: 'light' } });

    await fs.rm(legacyDir, { recursive: true, force: true });
  });
});
