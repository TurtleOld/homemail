import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDiscovery: vi.fn(),
  getToken: vi.fn(),
  saveToken: vi.fn(),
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
    saveToken = mocks.saveToken;
    saveRefreshedToken = mocks.saveRefreshedToken;
  },
}));

import { OAuthJMAPClient } from '@/lib/oauth-jmap-client';

describe('OAuthJMAPClient.refreshToken', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    vi.resetAllMocks();
    originalFetch = globalThis.fetch;
    mocks.getDiscovery.mockResolvedValue({ token_endpoint: 'https://idp.example.test/token' });
    mocks.getToken.mockResolvedValue({
      accessToken: 'stale-access-token',
      refreshToken: 'refresh-token-v1',
      expiresAt: Date.now() - 1000,
    });
    mocks.saveToken.mockResolvedValue(undefined);
    mocks.saveRefreshedToken.mockImplementation(async (accountId: string, _previous: unknown, next: object) => ({
      accountId,
      ...next,
      issuedAt: Date.now(),
    }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('deduplicates concurrent refreshes for the same account into a single token-endpoint request', async () => {
    let fetchCalls = 0;
    globalThis.fetch = vi.fn(async () => {
      fetchCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(
        JSON.stringify({ access_token: 'new-access-token', refresh_token: 'refresh-token-v2', expires_in: 3600 }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const client = new OAuthJMAPClient({
      discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
      clientId: 'client-1',
      baseUrl: 'https://stalwart.example.test',
      accountId: 'account-1',
    });

    // Simulate two independent pollers racing to refresh the same expired
    // token at the same time.
    await Promise.all([client.refreshToken(), client.refreshToken()]);

    expect(fetchCalls).toBe(1);
    expect(mocks.saveRefreshedToken).toHaveBeenCalledTimes(1);
    expect(mocks.saveRefreshedToken).toHaveBeenCalledWith(
      'account-1',
      expect.objectContaining({ refreshToken: 'refresh-token-v1' }),
      expect.objectContaining({ accessToken: 'new-access-token', refreshToken: 'refresh-token-v2' })
    );
  });

  it('stores nothing when another worker replaced the token during the refresh', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ access_token: 'new-access-token', refresh_token: 'refresh-token-v2', expires_in: 3600 }),
        { status: 200 }
      )
    ) as unknown as typeof fetch;
    mocks.saveRefreshedToken.mockResolvedValue({
      accountId: 'account-1',
      accessToken: 'other-worker-token',
      tokenType: 'Bearer',
      refreshToken: 'refresh-token-v9',
      issuedAt: Date.now(),
    });

    const client = new OAuthJMAPClient({
      discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
      clientId: 'client-1',
      baseUrl: 'https://stalwart.example.test',
      accountId: 'account-1',
    });

    await expect(client.refreshToken()).resolves.toBeUndefined();
    expect(mocks.saveRefreshedToken).toHaveBeenCalledTimes(1);
  });

  it('fails instead of recreating a token deleted during the refresh', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ access_token: 'new-access-token', refresh_token: 'refresh-token-v2', expires_in: 3600 }),
        { status: 200 }
      )
    ) as unknown as typeof fetch;
    mocks.saveRefreshedToken.mockResolvedValue(null);

    const client = new OAuthJMAPClient({
      discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
      clientId: 'client-1',
      baseUrl: 'https://stalwart.example.test',
      accountId: 'account-logged-out',
    });

    await expect(client.refreshToken()).rejects.toThrow(/Sign-in ended/);
    expect(mocks.saveToken).not.toHaveBeenCalled();
  });

  it('never redeems the same refresh token twice across separate client instances racing concurrently', async () => {
    const redeemedRefreshTokens: string[] = [];
    globalThis.fetch = vi.fn(async (_url, init: RequestInit) => {
      const params = new URLSearchParams(init.body as string);
      redeemedRefreshTokens.push(params.get('refresh_token')!);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(
        JSON.stringify({ access_token: 'new-access-token', refresh_token: 'refresh-token-v2', expires_in: 3600 }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const configFor = (accountId: string) => ({
      discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
      clientId: 'client-1',
      baseUrl: 'https://stalwart.example.test',
      accountId,
    });

    // stalwart-provider.ts creates a fresh OAuthJMAPClient per getClient()
    // call, so two "pollers" for the same account are two instances, not
    // one — the dedup key must be the account, not the instance.
    const pollerA = new OAuthJMAPClient(configFor('account-1'));
    const pollerB = new OAuthJMAPClient(configFor('account-1'));

    await Promise.all([pollerA.refreshToken(), pollerB.refreshToken()]);

    expect(redeemedRefreshTokens).toEqual(['refresh-token-v1']);
  });

  it('refuses a token endpoint redirect to another origin', async () => {
    const fetchMock = vi.fn(async (url: string | URL, _init?: RequestInit) => {
      if (String(url) === 'https://idp.example.test/token') {
        return new Response('', {
          status: 307,
          headers: { Location: 'https://evil.example.test/token' },
        });
      }
      return new Response(
        JSON.stringify({ access_token: 'leaked-token', expires_in: 3600 }),
        { status: 200 }
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const client = new OAuthJMAPClient({
      discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
      clientId: 'client-1',
      baseUrl: 'https://stalwart.example.test',
      accountId: 'account-redirect',
    });

    await expect(client.refreshToken()).rejects.toThrow(/origin|redirect/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).redirect).toBe('manual');
    expect(mocks.saveRefreshedToken).not.toHaveBeenCalled();
  });

  it('follows a same-origin redirect of the token endpoint', async () => {
    const fetchMock = vi.fn(async (url: string | URL, _init?: RequestInit) => {
      if (String(url) === 'https://idp.example.test/token') {
        return new Response('', {
          status: 307,
          headers: { Location: '/token-v2' },
        });
      }
      return new Response(
        JSON.stringify({
          access_token: 'new-access-token',
          refresh_token: 'refresh-token-v2',
          expires_in: 3600,
        }),
        { status: 200 }
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const client = new OAuthJMAPClient({
      discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
      clientId: 'client-1',
      baseUrl: 'https://stalwart.example.test',
      accountId: 'account-same-origin',
    });

    await client.refreshToken();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe('https://idp.example.test/token-v2');
    expect(mocks.saveRefreshedToken).toHaveBeenCalledTimes(1);
  });

  it('stops hitting the token endpoint for a confirmed-dead refresh token until the cooldown elapses', async () => {
    let fetchCalls = 0;
    globalThis.fetch = vi.fn(async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    }) as unknown as typeof fetch;

    const client = new OAuthJMAPClient({
      discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
      clientId: 'client-1',
      baseUrl: 'https://stalwart.example.test',
      accountId: 'account-cooldown',
    });

    await expect(client.refreshToken()).rejects.toThrow(/invalid_grant/);
    expect(fetchCalls).toBe(1);

    // A second poller (or the same one on the next 15s tick) tries again
    // before the cooldown elapses.
    await expect(client.refreshToken()).rejects.toThrow(/invalid_grant/);
    expect(fetchCalls).toBe(1);
  });

  it('retries immediately after a transient failure, without engaging the cooldown', async () => {
    let fetchCalls = 0;
    globalThis.fetch = vi.fn(async () => {
      fetchCalls += 1;
      return new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable' });
    }) as unknown as typeof fetch;

    const client = new OAuthJMAPClient({
      discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
      clientId: 'client-1',
      baseUrl: 'https://stalwart.example.test',
      accountId: 'account-transient',
    });

    await expect(client.refreshToken()).rejects.toThrow();
    await expect(client.refreshToken()).rejects.toThrow();

    expect(fetchCalls).toBe(2);
  });
});
