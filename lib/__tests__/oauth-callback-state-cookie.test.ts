import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  consumeOAuthState: vi.fn().mockResolvedValue({ codeVerifier: 'verifier-1' }),
  isStateRecentlyConsumed: vi.fn().mockResolvedValue(false),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fetch: vi.fn(),
}));

const jar = vi.hoisted(() => ({
  values: new Map<string, string>(),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = jar.values.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set: (name: string, value: string) => {
      if (value === '') {
        jar.values.delete(name);
      } else {
        jar.values.set(name, value);
      }
    },
    delete: (name: string) => {
      jar.values.delete(name);
    },
  }),
}));

vi.mock('@/lib/oauth-state-store', () => ({
  consumeOAuthState: mocks.consumeOAuthState,
  isStateRecentlyConsumed: mocks.isStateRecentlyConsumed,
}));

vi.mock('@/lib/oauth-discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/oauth-discovery')>();
  return {
    ...actual,
    OAuthDiscovery: class {
      async discover() {
        return {
          issuer: 'https://mail.example.test',
          authorization_endpoint: 'https://mail.example.test/oauth/authorize',
          token_endpoint: 'https://mail.example.test/oauth/token',
        };
      }
    },
  };
});

vi.mock('@/lib/logger', () => ({
  logger: { info: mocks.info, warn: mocks.warn, error: mocks.error, debug: vi.fn() },
}));

vi.mock('@/lib/security-logger', () => ({
  SecurityLogger: {
    logLoginFailed: vi.fn(),
    logLoginSuccess: vi.fn(),
    logRateLimitRejected: vi.fn(),
  },
}));

import { GET } from '@/app/api/auth/oauth/callback/route';

const CODE = 'code-abcdef123456';
const STATE = 'state-abcdef123456';
const COOKIE_NAME = 'oauth_state';

function callbackRequest(params: Record<string, string>): NextRequest {
  const url = new URL('https://mail.example.test/api/auth/oauth/callback');
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return new NextRequest(url);
}

function validCallback(): NextRequest {
  return callbackRequest({ code: CODE, state: STATE });
}

function errorCodeFrom(response: Response): string | null {
  return new URL(response.headers.get('location') as string).searchParams.get('error_code');
}

describe('GET /api/auth/oauth/callback state cookie', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    delete process.env.OAUTH_CLIENT_ID;
    delete process.env.OAUTH_REDIRECT_URI;
    delete process.env.STALWART_PUBLIC_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.TRUST_PROXY;

    mocks.consumeOAuthState.mockClear();
    mocks.isStateRecentlyConsumed.mockClear();
    mocks.info.mockClear();
    mocks.warn.mockClear();
    mocks.error.mockClear();
    mocks.fetch.mockReset();
    vi.stubGlobal('fetch', mocks.fetch);
    jar.values.clear();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.unstubAllGlobals();
  });

  it('rejects a callback that carries no state cookie', async () => {
    const response = await GET(validCallback());

    expect(response.status).toBe(307);
    expect(errorCodeFrom(response)).toBe('oauth_state_invalid');
    expect(mocks.consumeOAuthState).not.toHaveBeenCalled();
  });

  it('rejects a callback whose state cookie does not match and keeps the cookie', async () => {
    jar.values.set(COOKIE_NAME, 'state-someone-else');

    const response = await GET(validCallback());

    expect(errorCodeFrom(response)).toBe('oauth_state_invalid');
    expect(mocks.consumeOAuthState).not.toHaveBeenCalled();
    // A callback from another browser must not cancel the flow this one owns.
    expect(jar.values.get(COOKIE_NAME)).toBe('state-someone-else');
  });

  it('accepts a callback whose state cookie matches and clears it', async () => {
    jar.values.set(COOKIE_NAME, STATE);

    const response = await GET(validCallback());

    // The flow gets past the CSRF gate; the missing configuration stops it next.
    expect(errorCodeFrom(response)).toBe('oauth_configuration_error');
    expect(mocks.consumeOAuthState).toHaveBeenCalledTimes(1);
    expect(mocks.consumeOAuthState).toHaveBeenCalledWith(STATE);
    expect(jar.values.has(COOKIE_NAME)).toBe(false);
  });

  it('clears the cookie when the provider reported an error for our own flow', async () => {
    jar.values.set(COOKIE_NAME, STATE);

    const response = await GET(
      callbackRequest({ state: STATE, error: 'access_denied', error_description: 'user said no' })
    );

    expect(errorCodeFrom(response)).toBe('oauth_provider_error');
    expect(jar.values.has(COOKIE_NAME)).toBe(false);
  });

  it('keeps the cookie when the provider error belongs to another flow', async () => {
    jar.values.set(COOKIE_NAME, STATE);

    const response = await GET(
      callbackRequest({ state: 'state-someone-else', error: 'access_denied' })
    );

    expect(errorCodeFrom(response)).toBe('oauth_provider_error');
    expect(jar.values.get(COOKIE_NAME)).toBe(STATE);
  });

  it('replaces a non-standard provider error code with a fixed one in the log', async () => {
    jar.values.set(COOKIE_NAME, STATE);

    await GET(callbackRequest({ state: STATE, error: 'totally_made_up_error<script>' }));

    const logged = JSON.stringify(mocks.error.mock.calls);
    expect(logged).toContain('unknown_oauth_error');
    expect(logged).not.toContain('totally_made_up_error');
  });

  it('keeps a standard provider error code in the log', async () => {
    jar.values.set(COOKIE_NAME, STATE);

    await GET(callbackRequest({ state: STATE, error: 'access_denied' }));

    expect(JSON.stringify(mocks.error.mock.calls)).toContain('access_denied');
  });

  it('does not write the code, the state or the provider description into the log', async () => {
    jar.values.set(COOKIE_NAME, STATE);

    await GET(
      callbackRequest({
        state: STATE,
        error: 'access_denied',
        error_description: 'verbose provider detail',
      })
    );

    const logged = JSON.stringify([
      mocks.info.mock.calls,
      mocks.warn.mock.calls,
      mocks.error.mock.calls,
    ]);
    expect(logged).not.toContain(CODE);
    expect(logged).not.toContain(STATE);
    // Not even a prefix: an abbreviated state is still a state in the logs.
    expect(logged).not.toContain(STATE.substring(0, 8));
    expect(logged).not.toContain('verbose provider detail');
    expect(logged).toContain('/api/auth/oauth/callback');
  });

  it('logs only the status and error code when the token exchange fails', async () => {
    process.env.STALWART_BASE_URL = 'http://stalwart:8080';
    process.env.STALWART_PUBLIC_URL = 'https://mail.example.test';
    process.env.OAUTH_CLIENT_ID = 'mailclient';
    process.env.OAUTH_REDIRECT_URI = 'https://mail.example.test/api/auth/oauth/callback';
    jar.values.set(COOKIE_NAME, STATE);
    mocks.fetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: 'invalid_grant',
        error_description: 'the code was issued for another client',
      }),
    });

    const response = await GET(validCallback());

    expect(errorCodeFrom(response)).toBe('oauth_token_exchange_failed');

    const logged = JSON.stringify([mocks.info.mock.calls, mocks.error.mock.calls]);
    expect(logged).toContain('invalid_grant');
    expect(logged).toContain('400');
    // The raw body can quote the code and the PKCE verifier back at us.
    expect(logged).not.toContain('the code was issued for another client');
    expect(logged).not.toContain(CODE);
    expect(logged).not.toContain('verifier-1');
  });
});
