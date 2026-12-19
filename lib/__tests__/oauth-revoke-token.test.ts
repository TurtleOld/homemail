import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getToken: vi.fn(),
  getDiscovery: vi.fn(),
  fetch: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@/lib/oauth-discovery', () => ({
  OAuthDiscovery: class {
    discover = mocks.getDiscovery;
  },
}));

vi.mock('@/lib/oauth-token-store', () => ({
  OAuthTokenStore: class {
    getToken = mocks.getToken;
  },
  withAccountTokenLock: async (_accountId: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: mocks.info, warn: mocks.warn, error: vi.fn(), debug: vi.fn() },
}));

import { OAuthJMAPClient } from '../oauth-jmap-client';
import type { StoredToken } from '../oauth-token-store';

const ACCOUNT_ID = 'user@example.test';

function client(): OAuthJMAPClient {
  return new OAuthJMAPClient({
    discoveryUrl: 'https://mail.example.test/.well-known/oauth-authorization-server',
    clientId: 'mailclient',
    baseUrl: 'http://stalwart:8080',
    accountId: ACCOUNT_ID,
  });
}

function token(): StoredToken {
  return {
    accountId: ACCOUNT_ID,
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    tokenType: 'Bearer',
    issuedAt: Date.now(),
  };
}

function bodies(): URLSearchParams[] {
  return mocks.fetch.mock.calls.map(
    ([, init]) => new URLSearchParams(String((init as RequestInit).body))
  );
}

describe('OAuthJMAPClient.revokeToken', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mocks.fetch);
    mocks.fetch.mockReset();
    mocks.fetch.mockResolvedValue({ ok: true });
    mocks.warn.mockReset();
    mocks.info.mockReset();
    mocks.getToken.mockReset();
    mocks.getDiscovery.mockReset();
    mocks.getDiscovery.mockResolvedValue({
      issuer: 'https://mail.example.test',
      authorization_endpoint: 'https://mail.example.test/oauth/authorize',
      token_endpoint: 'https://mail.example.test/oauth/token',
      revocation_endpoint: 'https://mail.example.test/oauth/revoke',
    });
  });

  it('revokes the refresh token as well as the access token', async () => {
    await client().revokeToken(token());

    expect(bodies().map((body) => body.get('token_type_hint'))).toEqual([
      'access_token',
      'refresh_token',
    ]);
    expect(bodies().map((body) => body.get('token'))).toEqual(['access-1', 'refresh-1']);
    expect(
      mocks.fetch.mock.calls.every(([url]) => url === 'https://mail.example.test/oauth/revoke')
    ).toBe(true);
  });

  it('revokes only the access token when the grant has no refresh token', async () => {
    await client().revokeToken({ ...token(), refreshToken: undefined });

    expect(bodies().map((body) => body.get('token_type_hint'))).toEqual(['access_token']);
  });

  it('still revokes the refresh token when the access token request fails', async () => {
    mocks.fetch.mockReset();
    mocks.fetch.mockRejectedValueOnce(new Error('network down'));
    mocks.fetch.mockResolvedValueOnce({ ok: true });

    await client().revokeToken(token());

    expect(bodies().map((body) => body.get('token_type_hint'))).toEqual([
      'access_token',
      'refresh_token',
    ]);
    expect(mocks.warn).toHaveBeenCalledWith(
      '[OAuth] Token revocation failed',
      expect.objectContaining({ hint: 'access_token' })
    );
  });

  it('logs the status of a revocation the server rejected', async () => {
    mocks.fetch.mockResolvedValue({ ok: false, status: 400 });

    await client().revokeToken(token());

    expect(mocks.warn).toHaveBeenCalledWith('[OAuth] Token revocation rejected', {
      hint: 'access_token',
      status: 400,
    });
    expect(mocks.warn).toHaveBeenCalledWith('[OAuth] Token revocation rejected', {
      hint: 'refresh_token',
      status: 400,
    });
  });

  it('does not follow a revocation redirect to another origin', async () => {
    mocks.fetch.mockReset();
    mocks.fetch.mockImplementation(
      async () =>
        new Response('', {
          status: 302,
          headers: { Location: 'https://evil.example.test/revoke' },
        })
    );

    await client().revokeToken(token());

    expect(mocks.fetch).toHaveBeenCalled();
    expect(
      mocks.fetch.mock.calls.every(
        ([url]) => String(url) === 'https://mail.example.test/oauth/revoke'
      )
    ).toBe(true);
    expect((mocks.fetch.mock.calls[0]?.[1] as RequestInit).redirect).toBe('manual');
    expect(mocks.warn).toHaveBeenCalledWith(
      '[OAuth] Token revocation failed',
      expect.objectContaining({ hint: expect.any(String) })
    );
  });

  it('falls back to the next discovery candidate when revocation discovery fails', async () => {
    mocks.getDiscovery.mockRejectedValueOnce(new Error('first discovery unreachable'));
    const fallbackClient = new OAuthJMAPClient({
      discoveryUrl: 'https://first.example.test/.well-known/oauth-authorization-server',
      discoveryUrls: [
        'https://first.example.test/.well-known/oauth-authorization-server',
        'https://mail.example.test/.well-known/oauth-authorization-server',
      ],
      clientId: 'mailclient',
      baseUrl: 'http://stalwart:8080',
      accountId: ACCOUNT_ID,
    });

    await fallbackClient.revokeToken(token());

    expect(mocks.getDiscovery).toHaveBeenCalledTimes(2);
    expect(mocks.fetch).toHaveBeenCalled();
    expect(
      mocks.fetch.mock.calls.every(([url]) => url === 'https://mail.example.test/oauth/revoke')
    ).toBe(true);
  });

  it('does nothing when the server advertises no revocation endpoint', async () => {
    mocks.getDiscovery.mockResolvedValue({
      issuer: 'https://mail.example.test',
      authorization_endpoint: 'https://mail.example.test/oauth/authorize',
      token_endpoint: 'https://mail.example.test/oauth/token',
    });

    await client().revokeToken(token());

    // Guessing a /revoke path would post the token to an endpoint that does not
    // exist, which Stalwart 0.15/0.16 would answer with an error at best.
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.info).toHaveBeenCalledWith(
      '[OAuth] Server advertises no revocation endpoint, skipping token revocation'
    );
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('does nothing when the account has no stored token', async () => {
    mocks.getToken.mockResolvedValue(null);

    await client().revokeToken();

    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
