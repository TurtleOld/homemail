/**
 * Repeated refresh and revocation calls share the process-wide discovery cache.
 *
 * Creating an OAuth client per request must not refetch the authorization
 * server metadata for every token operation inside its TTL.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DISCOVERY_URL = 'https://cache.example.test/.well-known/oauth-authorization-server';
const ACCOUNT_ID = 'account-cache';

const mocks = vi.hoisted(() => ({
  token: {
    accountId: 'account-cache',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    tokenType: 'Bearer',
    issuedAt: 1,
  } as Record<string, unknown>,
  fetch: vi.fn(),
}));

vi.mock('@/lib/oauth-token-store', () => ({
  withAccountTokenLock: async (_accountId: string, fn: () => Promise<unknown>) => fn(),
  OAuthTokenStore: class {
    async getToken() {
      return mocks.token;
    }

    async saveRefreshedToken(
      accountId: string,
      _previous: unknown,
      next: Record<string, unknown>
    ) {
      mocks.token = { accountId, ...next, issuedAt: Date.now() };
      return mocks.token;
    }
  },
}));

import { OAuthDiscovery } from '@/lib/oauth-discovery';
import { OAuthJMAPClient } from '@/lib/oauth-jmap-client';

const CONFIG = {
  discoveryUrl: DISCOVERY_URL,
  clientId: 'mailclient',
  baseUrl: 'http://stalwart:8080',
  accountId: ACCOUNT_ID,
};

const DISCOVERY = {
  issuer: 'https://cache.example.test',
  token_endpoint: 'https://cache.example.test/token',
  revocation_endpoint: 'https://cache.example.test/revoke',
};

function createClient(): OAuthJMAPClient {
  return new OAuthJMAPClient(CONFIG);
}

describe('OAuthJMAPClient discovery cache reuse', () => {
  const originalEnv = process.env;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetAllMocks();
    new OAuthDiscovery(DISCOVERY_URL).clearCache();
    process.env = { ...originalEnv, STALWART_PUBLIC_URL: 'https://cache.example.test' };
    mocks.token = {
      accountId: ACCOUNT_ID,
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      tokenType: 'Bearer',
      issuedAt: 1,
    };
    mocks.fetch.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      if (String(url) === DISCOVERY_URL) {
        return new Response(JSON.stringify(DISCOVERY), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (String(url) === DISCOVERY.revocation_endpoint) {
        return new Response('', { status: 200 });
      }
      if (String(url) === DISCOVERY.token_endpoint) {
        const body = new URLSearchParams(String(init?.body));
        return new Response(
          JSON.stringify({
            access_token: `access-${body.get('refresh_token')}`,
            refresh_token: 'refresh-next',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('unexpected request', { status: 500 });
    });
    vi.stubGlobal('fetch', mocks.fetch);
  });

  afterEach(() => {
    new OAuthDiscovery(DISCOVERY_URL).clearCache();
    process.env = originalEnv;
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
  });

  it('does not refetch discovery between refresh and revocation on new clients', async () => {
    await createClient().refreshToken();
    await createClient().refreshToken();
    await createClient().revokeToken(mocks.token as never);

    const discoveryCalls = mocks.fetch.mock.calls.filter(
      ([url]) => String(url) === DISCOVERY_URL
    );
    expect(discoveryCalls).toHaveLength(1);
  });
});
