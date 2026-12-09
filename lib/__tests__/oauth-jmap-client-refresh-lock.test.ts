import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  getDiscovery: vi.fn(),
}));

vi.mock('@/lib/oauth-device-flow', () => ({
  DeviceFlowClient: class {
    getDiscovery = mocks.getDiscovery;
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

    // The second process is known to be waiting for the lock once it has tried
    // to create the lock file a second time (the first try belongs to the
    // process that holds it). The account id reaches the file only as a digest.
    const accountDigest = crypto.createHash('sha256').update(ACCOUNT_ID).digest('hex');
    const lockPath = path.join(dataDir, `oauth-refresh_${accountDigest}.json.lock`);
    const realOpen = fs.open.bind(fs);
    let lockAttempts = 0;
    let markContended!: () => void;
    const lockContended = new Promise<void>((resolve) => {
      markContended = resolve;
    });
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (String(args[0]) === lockPath) {
        lockAttempts += 1;
        if (lockAttempts >= 2) {
          markContended();
        }
      }
      return (realOpen as (...params: typeof args) => ReturnType<typeof fs.open>)(...args);
    });

    // Two module instances stand in for two worker processes: each has its own
    // in-process refresh dedupe, so only the file lock can serialize them.
    const firstProcess = await import('@/lib/oauth-jmap-client');
    vi.resetModules();
    const secondProcess = await import('@/lib/oauth-jmap-client');

    const firstRefresh = new firstProcess.OAuthJMAPClient(config).refreshToken();
    await fetchOpened;
    const secondRefresh = new secondProcess.OAuthJMAPClient(config).refreshToken();

    // Release the first request only once the second one has read the stale
    // token and queued on the shared lock.
    await lockContended;
    releaseFetch();
    await Promise.all([firstRefresh, secondRefresh]);

    expect(fetchCalls).toBe(1);
    const store = await import('@/lib/oauth-token-store');
    await expect(new store.OAuthTokenStore().getToken(ACCOUNT_ID)).resolves.toMatchObject({
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
    });
  });
});
