import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StoredToken } from '@/lib/oauth-token-store';

const token = (accessToken: string): StoredToken => ({
  accountId: 'account-1',
  accessToken,
  tokenType: 'Bearer',
  expiresAt: Date.now() + 3_600_000,
  issuedAt: Date.now(),
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('OAuth token store', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-oauth-tokens-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  async function writeTokensFile(tokens: Record<string, StoredToken>): Promise<void> {
    const { writeEncryptedStorage } = await import('@/lib/storage');
    await writeEncryptedStorage('oauth-tokens', tokens);
  }

  async function readTokensFile(): Promise<Record<string, StoredToken>> {
    const { readEncryptedStorage } = await import('@/lib/storage');
    return readEncryptedStorage<Record<string, StoredToken>>('oauth-tokens', {});
  }

  it('picks up a token another worker saved after the cache was filled', async () => {
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const store = new OAuthTokenStore();
    await expect(store.loadTokens()).resolves.toHaveProperty('size', 0);

    await writeTokensFile({ 'account-1': token('access-1') });

    const reader = new OAuthTokenStore();
    await expect(reader.getToken('account-1')).resolves.toMatchObject({ accessToken: 'access-1' });
  });

  it('does not resurrect a token another worker deleted', async () => {
    await writeTokensFile({ 'account-1': token('access-1') });
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const store = new OAuthTokenStore();
    await expect(store.getToken('account-1')).resolves.not.toBeNull();

    await writeTokensFile({});

    const reader = new OAuthTokenStore();
    await expect(reader.getToken('account-1')).resolves.toBeNull();
  });

  it('keeps tokens saved concurrently for different accounts', async () => {
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const first = new OAuthTokenStore();
    const second = new OAuthTokenStore();

    await Promise.all([
      first.saveToken('account-1', { accessToken: 'access-1', tokenType: 'Bearer' }),
      second.saveToken('account-2', { accessToken: 'access-2', tokenType: 'Bearer' }),
    ]);

    const onDisk = await readTokensFile();
    expect(Object.keys(onDisk).sort()).toEqual(['account-1', 'account-2']);
    await expect(second.getToken('account-2')).resolves.toMatchObject({ accessToken: 'access-2' });
  });

  it('deletes a token that expired without a refresh token', async () => {
    await writeTokensFile({
      'account-1': { ...token('access-1'), expiresAt: Date.now() - 1_000 },
    });

    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const store = new OAuthTokenStore();

    await expect(store.getToken('account-1')).resolves.toBeNull();
    await expect(readTokensFile()).resolves.toEqual({});
  });

  it('does not delete a token another worker refreshed meanwhile', async () => {
    await writeTokensFile({
      'account-1': { ...token('access-1'), expiresAt: Date.now() - 1_000 },
    });

    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const { withStorageLock, writeEncryptedStorage } = await import('@/lib/storage');
    const store = new OAuthTokenStore();

    let releaseLock!: () => void;
    let markLocked!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockHeld = new Promise<void>((resolve) => {
      markLocked = resolve;
    });

    // Another worker refreshes the token while this process waits to prune the
    // expired record it read before the refresh.
    const refresh = withStorageLock('oauth-tokens', async () => {
      markLocked();
      await lockGate;
      await writeEncryptedStorage('oauth-tokens', { 'account-1': token('access-2') });
    });
    await lockHeld;

    const reading = store.getToken('account-1');
    await sleep(20);
    releaseLock();
    await refresh;

    await expect(reading).resolves.toMatchObject({ accessToken: 'access-2' });
    await expect(readTokensFile()).resolves.toMatchObject({
      'account-1': { accessToken: 'access-2' },
    });
  });

  it('stores a refreshed token while the record it came from is still current', async () => {
    await writeTokensFile({ 'account-1': token('access-1') });
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const store = new OAuthTokenStore();
    const previous = await store.getToken('account-1');

    const saved = await store.saveRefreshedToken('account-1', previous!, {
      accessToken: 'access-2',
      tokenType: 'Bearer',
    });

    expect(saved).toMatchObject({ accessToken: 'access-2' });
    await expect(readTokensFile()).resolves.toMatchObject({
      'account-1': { accessToken: 'access-2' },
    });
  });

  it('keeps the token another worker stored during a refresh', async () => {
    await writeTokensFile({ 'account-1': token('access-1') });
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const store = new OAuthTokenStore();
    const previous = await store.getToken('account-1');

    await writeTokensFile({ 'account-1': token('access-9') });

    const saved = await store.saveRefreshedToken('account-1', previous!, {
      accessToken: 'access-2',
      tokenType: 'Bearer',
    });

    expect(saved).toMatchObject({ accessToken: 'access-9' });
    await expect(readTokensFile()).resolves.toMatchObject({
      'account-1': { accessToken: 'access-9' },
    });
  });

  it('does not recreate a token deleted during a refresh', async () => {
    await writeTokensFile({ 'account-1': token('access-1') });
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const store = new OAuthTokenStore();
    const previous = await store.getToken('account-1');

    await writeTokensFile({});

    await expect(
      store.saveRefreshedToken('account-1', previous!, { accessToken: 'access-2', tokenType: 'Bearer' })
    ).resolves.toBeNull();
    await expect(readTokensFile()).resolves.toEqual({});
  });

  it('deletes a token only while it is still the stored one', async () => {
    await writeTokensFile({ 'account-1': token('access-1') });
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const store = new OAuthTokenStore();
    const observed = await store.getToken('account-1');

    // A fresh sign-in lands while the logout request was prepared.
    await writeTokensFile({ 'account-1': token('access-2') });

    await expect(store.deleteTokenIfMatches('account-1', observed!)).resolves.toBe(false);
    await expect(readTokensFile()).resolves.toMatchObject({
      'account-1': { accessToken: 'access-2' },
    });
  });

  it('deletes the token while the record is unchanged', async () => {
    await writeTokensFile({ 'account-1': token('access-1') });
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const store = new OAuthTokenStore();
    const observed = await store.getToken('account-1');

    await expect(store.deleteTokenIfMatches('account-1', observed!)).resolves.toBe(true);
    await expect(readTokensFile()).resolves.toEqual({});
  });

  it('throws instead of dropping tokens it cannot decrypt', async () => {
    const unreadable = 'not-a-valid-encrypted-payload';
    const { runStorageWrite } = await import('@/lib/database');
    await runStorageWrite((db) => {
      db.prepare(
        'INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 1, ?)',
      ).run('oauth-tokens', unreadable, Date.now());
    });

    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    const store = new OAuthTokenStore();

    await expect(store.loadTokens()).rejects.toThrow(/oauth-tokens/);
    const stored = await runStorageWrite((db) => {
      const row = db.prepare('SELECT value FROM storage_slots WHERE key = ?').get('oauth-tokens') as
        | { value: string }
        | undefined;
      return row?.value;
    });
    expect(stored).toBe(unreadable);
  });
});
