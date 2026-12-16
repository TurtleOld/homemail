import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  getDiscovery: vi.fn(),
}));

vi.mock('@/lib/oauth-discovery', () => ({
  OAuthDiscovery: class {
    discover = mocks.getDiscovery;
  },
}));

const ACCOUNT_ID = 'account-1';

const config = {
  discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
  clientId: 'client-1',
  baseUrl: 'https://stalwart.example.test',
  accountId: ACCOUNT_ID,
};

describe('OAuth token refresh across processes', () => {
  let dataDir: string;
  let originalFetch: typeof fetch;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-refresh-lock-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    originalFetch = globalThis.fetch;
    mocks.getDiscovery.mockResolvedValue({ token_endpoint: 'https://idp.example.test/token' });
    vi.resetModules();
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('redeems the refresh token once when two processes race', async () => {
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    await new OAuthTokenStore().saveToken(ACCOUNT_ID, {
      accessToken: 'access-1',
      tokenType: 'Bearer',
      expiresAt: Date.now() - 1_000,
      refreshToken: 'refresh-1',
    });

    let fetchCalls = 0;
    let openFetch!: () => void;
    let releaseFetch!: () => void;
    const fetchOpened = new Promise<void>((resolve) => {
      openFetch = resolve;
    });
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    globalThis.fetch = vi.fn(async () => {
      fetchCalls += 1;
      openFetch();
      await fetchGate;
      return new Response(
        JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    // Two module instances stand in for two worker processes: each has its own
    // in-process refresh dedupe and write queue, so only SQLite's write lock can
    // serialize them.
    const firstProcess = await import('@/lib/oauth-jmap-client');
    vi.resetModules();
    const secondProcess = await import('@/lib/oauth-jmap-client');

    const firstRefresh = new firstProcess.OAuthJMAPClient(config).refreshToken();
    await fetchOpened;
    const secondRefresh = new secondProcess.OAuthJMAPClient(config).refreshToken();

    // Give the second process time to read the stale token and queue on the
    // SQLite write lock held by the first one, then let the refresh finish.
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseFetch();
    await Promise.all([firstRefresh, secondRefresh]);

    expect(fetchCalls).toBe(1);
    const store = await import('@/lib/oauth-token-store');
    await expect(new store.OAuthTokenStore().getToken(ACCOUNT_ID)).resolves.toMatchObject({
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
    });
  });
  it('allows database writes while a refresh request is in flight', async () => {
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    await new OAuthTokenStore().saveToken(ACCOUNT_ID, {
      accessToken: 'access-1',
      tokenType: 'Bearer',
      expiresAt: Date.now() - 1_000,
      refreshToken: 'refresh-1',
    });

    let openFetch!: () => void;
    let releaseFetch!: () => void;
    const fetchOpened = new Promise<void>((resolve) => {
      openFetch = resolve;
    });
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    globalThis.fetch = vi.fn(async () => {
      openFetch();
      await fetchGate;
      return new Response(
        JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const { OAuthJMAPClient } = await import('@/lib/oauth-jmap-client');
    const refresh = new OAuthJMAPClient(config).refreshToken();
    await fetchOpened;

    const { writeStorage, readStorage } = await import('@/lib/storage');
    const writeResult = await Promise.race([
      writeStorage('labels:account-1', [{ id: 'written-during-refresh' }]).then(() => 'written'),
      new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 300)),
    ]);

    releaseFetch();
    await refresh;

    expect(writeResult).toBe('written');
    await expect(readStorage('labels:account-1', [])).resolves.toEqual([
      { id: 'written-during-refresh' },
    ]);
  });
});
