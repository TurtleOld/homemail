/**
 * The refresh-failure cooldown outlives the grant it was recorded for: after a
 * new sign-in the cached error must not keep refusing the fresh token.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDiscovery: vi.fn(),
  getToken: vi.fn(),
  saveRefreshedToken: vi.fn(),
}));

vi.mock('@/lib/oauth-discovery', () => ({
  OAuthDiscovery: class {
    discover = mocks.getDiscovery;
  },
}));

vi.mock('@/lib/oauth-token-store', () => ({
  withAccountTokenLock: async (
    _accountId: string,
    fn: () => Promise<unknown>
  ): Promise<unknown> => fn(),
  OAuthTokenStore: class {
    getToken = mocks.getToken;
    saveToken = vi.fn();
    saveRefreshedToken = mocks.saveRefreshedToken;
  },
}));

import { OAuthJMAPClient, clearRefreshFailureCache } from '@/lib/oauth-jmap-client';

const ACCOUNT_ID = 'account-1';

function client(accountId = ACCOUNT_ID): OAuthJMAPClient {
  return new OAuthJMAPClient({
    discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
    clientId: 'client-1',
    baseUrl: 'https://stalwart.example.test',
    accountId,
  });
}

describe('refresh failure cooldown', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    vi.resetAllMocks();
    originalFetch = globalThis.fetch;
    mocks.getDiscovery.mockResolvedValue({ token_endpoint: 'https://idp.example.test/token' });
    mocks.getToken.mockResolvedValue({
      accountId: ACCOUNT_ID,
      accessToken: 'stale-access-token',
      tokenType: 'Bearer',
      refreshToken: 'dead-refresh-token',
      expiresAt: Date.now() - 1_000,
      issuedAt: Date.now() - 3_600_000,
    });
    mocks.saveRefreshedToken.mockImplementation(
      async (accountId: string, _previous: unknown, next: object) => ({
        accountId,
        ...next,
        issuedAt: Date.now(),
      })
    );
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearRefreshFailureCache(ACCOUNT_ID);
  });

  it('refuses a repeat refresh for a dead grant without asking the server again', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(client().refreshToken()).rejects.toThrow(/invalid_grant/);
    await expect(client().refreshToken()).rejects.toThrow(/invalid_grant/);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('tries again once the cooldown for the account is cleared by a new sign-in', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(client().refreshToken()).rejects.toThrow(/invalid_grant/);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The callback stores the token of the new sign-in and drops the cooldown.
    mocks.getToken.mockResolvedValue({
      accountId: ACCOUNT_ID,
      accessToken: 'fresh-access-token',
      tokenType: 'Bearer',
      refreshToken: 'fresh-refresh-token',
      expiresAt: Date.now() + 3_600_000,
      issuedAt: Date.now(),
    });
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 }),
        { status: 200 }
      )
    ) as unknown as typeof fetch;
    clearRefreshFailureCache(ACCOUNT_ID);

    await expect(client().refreshToken()).resolves.toBeUndefined();
    expect(mocks.saveRefreshedToken).toHaveBeenCalledWith(
      ACCOUNT_ID,
      expect.objectContaining({ refreshToken: 'fresh-refresh-token' }),
      expect.objectContaining({ accessToken: 'rotated-access', refreshToken: 'rotated-refresh' })
    );
  });

  it('leaves the cooldown of another account alone', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(client('other-account').refreshToken()).rejects.toThrow(/invalid_grant/);
    clearRefreshFailureCache(ACCOUNT_ID);

    try {
      await expect(client('other-account').refreshToken()).rejects.toThrow(/invalid_grant/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      clearRefreshFailureCache('other-account');
    }
  });
});
