/**
 * The destination after a successful OAuth sign-in: the page the user was sent
 * away from when the flow recorded one, the locale inbox otherwise.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  consumeOAuthState: vi.fn(),
  createSession: vi.fn().mockResolvedValue('session-1'),
  getAccountSettings: vi.fn().mockResolvedValue({ locale: { language: 'en' } }),
  saveToken: vi.fn(),
  getToken: vi.fn().mockResolvedValue({ accessToken: 'access-token' }),
  fetch: vi.fn(),
  assertHeld: vi.fn(),
}));

vi.mock('@/lib/oauth-state-store', () => ({
  consumeOAuthState: mocks.consumeOAuthState,
  isStateRecentlyConsumed: vi.fn().mockResolvedValue(false),
}));

vi.mock('@/lib/oauth-state-cookie', () => ({
  getOAuthStateCookie: vi.fn().mockResolvedValue('state-1'),
  isOAuthStateCookieMatch: () => true,
  clearOAuthStateCookie: vi.fn(),
}));

vi.mock('@/lib/oauth-discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/oauth-discovery')>();
  return {
    ...actual,
    OAuthDiscovery: class {
      async discover() {
        return { token_endpoint: 'https://idp.example.test/token' };
      }
    },
  };
});

vi.mock('@/lib/oauth-token-store', () => ({
  withAccountTokenLock: async (
    _accountId: string,
    fn: (lease: unknown) => Promise<unknown>,
  ) =>
    fn({
      key: 'oauth-refresh',
      owner: 'test',
      assertHeld: mocks.assertHeld,
    }),
  OAuthTokenStore: class {
    saveToken = mocks.saveToken;
    getToken = mocks.getToken;
  },
}));

vi.mock('@/lib/session', () => ({
  createSession: mocks.createSession,
  getSession: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/settings-store', () => ({ getAccountSettings: mocks.getAccountSettings }));

vi.mock('@/providers/stalwart-jmap/jmap-client', () => ({
  JMAPClient: class {
    async getSession() {
      return {
        primaryAccounts: { mail: 'acc-1' },
        accounts: { 'acc-1': { id: 'acc-1', name: 'user@example.test' } },
      };
    }
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/security-logger', () => ({
  SecurityLogger: { logLoginFailed: vi.fn(), logLoginSuccess: vi.fn() },
}));

import { GET } from '@/app/api/auth/oauth/callback/route';

function callbackRequest(): NextRequest {
  return new NextRequest(
    'https://mail.example.test/api/auth/oauth/callback?code=code-1&state=state-1'
  );
}

describe('GET /api/auth/oauth/callback destination', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env.STALWART_BASE_URL = 'http://stalwart:8080';
    process.env.STALWART_PUBLIC_URL = 'https://mail.example.test';
    process.env.OAUTH_CLIENT_ID = 'mailclient';
    process.env.OAUTH_REDIRECT_URI = 'https://mail.example.test/api/auth/oauth/callback';
    process.env.NEXT_PUBLIC_APP_URL = 'https://mail.example.test';

    mocks.consumeOAuthState.mockReset();
    mocks.fetch.mockReset();
    mocks.assertHeld.mockReset();
    mocks.assertHeld.mockResolvedValue(undefined);
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: 'access-token',
        token_type: 'Bearer',
        expires_in: 3600,
      }),
    });
    vi.stubGlobal('fetch', mocks.fetch);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.unstubAllGlobals();
    delete process.env.NEXT_PUBLIC_APP_URL;
  });

  it('returns the user to the page that sent them to sign-in', async () => {
    mocks.consumeOAuthState.mockResolvedValue({
      codeVerifier: 'verifier-1',
      redirectTo: '/ru/settings?tab=account',
    });

    const response = await GET(callbackRequest());

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'https://mail.example.test/ru/settings?tab=account'
    );
    expect(mocks.getAccountSettings).not.toHaveBeenCalled();
  });

  it('falls back to the locale inbox when the flow recorded no destination', async () => {
    mocks.consumeOAuthState.mockResolvedValue({ codeVerifier: 'verifier-1' });

    const response = await GET(callbackRequest());

    expect(response.headers.get('location')).toBe('https://mail.example.test/en/mail');
  });

  it('ignores a stored destination that leaves the site', async () => {
    mocks.consumeOAuthState.mockResolvedValue({
      codeVerifier: 'verifier-1',
      redirectTo: 'https://evil.test/phish',
    });

    const response = await GET(callbackRequest());

    expect(response.headers.get('location')).toBe('https://mail.example.test/en/mail');
  });

  it('refuses a token exchange redirect to another origin', async () => {
    mocks.consumeOAuthState.mockResolvedValue({ codeVerifier: 'verifier-1' });
    mocks.fetch.mockReset();
    mocks.fetch.mockResolvedValue(
      new Response('', {
        status: 307,
        headers: { Location: 'https://evil.example.test/token' },
      })
    );

    const response = await GET(callbackRequest());

    expect(response.headers.get('location')).toContain('error_code=oauth_failed');
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect((mocks.fetch.mock.calls[0]?.[1] as RequestInit).redirect).toBe('manual');
  });

  it('gives the token exchange request an explicit timeout', async () => {
    mocks.consumeOAuthState.mockResolvedValue({ codeVerifier: 'verifier-1' });
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    await GET(callbackRequest());

    const options = mocks.fetch.mock.calls[0]?.[1] as RequestInit;
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
  });


  it('does not store tokens or create a session when the account lease is lost', async () => {
    mocks.saveToken.mockClear();
    mocks.createSession.mockClear();
    mocks.consumeOAuthState.mockResolvedValue({ codeVerifier: 'verifier-1' });
    mocks.assertHeld.mockRejectedValueOnce(
      Object.assign(new Error('lease lost'), { code: 'STORAGE_LEASE_LOST' }),
    );

    const response = await GET(callbackRequest());

    expect(response.headers.get('location')).toBe(
      'https://mail.example.test/login?error_code=oauth_failed',
    );
    expect(mocks.saveToken).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });
});