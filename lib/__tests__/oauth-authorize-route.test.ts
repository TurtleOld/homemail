import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  storeOAuthState: vi.fn().mockResolvedValue(undefined),
  checkRateLimit: vi.fn(() => ({
    allowed: true,
    remaining: 10,
    resetAt: Date.now() + 60_000,
    blockedUntil: undefined as number | undefined,
  })),
  discovery: {
    scopes_supported: undefined as string[] | undefined,
  },
}));

const jar = vi.hoisted(() => ({
  values: new Map<string, string>(),
  options: new Map<string, Record<string, unknown>>(),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = jar.values.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      jar.values.set(name, value);
      jar.options.set(name, options);
    },
    delete: (name: string) => {
      jar.values.delete(name);
    },
  }),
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
          ...(mocks.discovery.scopes_supported
            ? { scopes_supported: mocks.discovery.scopes_supported }
            : {}),
        };
      }
    },
  };
});

vi.mock('@/lib/oauth-state-store', () => ({
  storeOAuthState: mocks.storeOAuthState,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/security-logger', () => ({
  SecurityLogger: { logRateLimitRejected: vi.fn(), logLoginFailed: vi.fn() },
}));

import { GET } from '@/app/api/auth/oauth/authorize/route';
import { getOAuthStateCookieName } from '@/lib/oauth-state-cookie';

function authorizeRequest(search = ''): NextRequest {
  return new NextRequest(`https://mail.example.test/api/auth/oauth/authorize${search}`);
}

function stateFromLocation(location: string | null): string {
  const state = new URL(location as string).searchParams.get('state');
  if (!state) throw new Error('authorize redirect carries no state');
  return state;
}

describe('GET /api/auth/oauth/authorize', () => {
  beforeEach(() => {
    process.env.STALWART_BASE_URL = 'http://stalwart:8080';
    process.env.STALWART_PUBLIC_URL = 'https://mail.example.test';
    process.env.OAUTH_CLIENT_ID = 'mailclient';
    process.env.OAUTH_REDIRECT_URI = 'https://mail.example.test/api/auth/oauth/callback';
    process.env.OAUTH_DISCOVERY_URL =
      'https://mail.example.test/.well-known/oauth-authorization-server';
    mocks.storeOAuthState.mockClear();
    mocks.checkRateLimit.mockReturnValue({
      allowed: true,
      remaining: 10,
      resetAt: Date.now() + 60_000,
      blockedUntil: undefined,
    });
    jar.values.clear();
    jar.options.clear();
    mocks.discovery.scopes_supported = undefined;
    delete process.env.USE_HTTPS;
  });

  afterEach(() => {
    delete process.env.USE_HTTPS;
  });

  it('binds the generated state to a browser cookie', async () => {
    const response = await GET(authorizeRequest());
    const state = stateFromLocation(response.headers.get('location'));

    expect(response.status).toBe(307);
    expect(jar.values.get(getOAuthStateCookieName())).toBe(state);
    expect(jar.options.get(getOAuthStateCookieName())).toMatchObject({
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
    });
    expect(mocks.storeOAuthState).toHaveBeenCalledTimes(1);
    expect(mocks.storeOAuthState.mock.calls[0][0]).toBe(state);
  });


  it('gives the discovery request an explicit timeout', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    const response = await GET(authorizeRequest());

    expect(response.status).toBe(307);
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
  });

  it('asks for the scopes Stalwart advertises', async () => {
    const response = await GET(authorizeRequest());

    const scope = new URL(response.headers.get('location') as string).searchParams.get('scope');
    expect(scope).toBe('openid offline_access urn:ietf:params:oauth:scope:mail');
  });

  it('uses the mail scope and scopes_supported reported by discovery', async () => {
    mocks.discovery.scopes_supported = [
      'openid',
      'offline_access',
      'mail',
      'urn:ietf:params:oauth:scope:calendar',
    ];

    const response = await GET(authorizeRequest());

    const scope = new URL(response.headers.get('location') as string).searchParams.get('scope');
    expect(scope).toBe('openid offline_access mail');
  });

  it('drops a scope the server does not advertise', async () => {
    mocks.discovery.scopes_supported = [
      'openid',
      'urn:ietf:params:oauth:scope:mail',
    ];

    const response = await GET(authorizeRequest());

    const scope = new URL(response.headers.get('location') as string).searchParams.get('scope');
    expect(scope).toBe('openid urn:ietf:params:oauth:scope:mail');
  });

  it.each([
    ['only identity scopes', ['openid', 'offline_access']],
    ['an empty list', []],
  ])('refuses to start sign-in when scopes_supported has %s without a mail scope', async (_label, scopes) => {
    mocks.discovery.scopes_supported = scopes;

    const response = await GET(authorizeRequest());

    expect(response.status).toBe(503);
    expect(response.headers.get('location')).toBeNull();
    expect(await response.json()).toEqual({
      error: 'OAuth server does not advertise a mail scope',
      unavailable: true,
    });
    expect(mocks.storeOAuthState).not.toHaveBeenCalled();
    expect(jar.values.size).toBe(0);
  });

  it('records the page the user was on so sign-in can return them there', async () => {
    await GET(authorizeRequest('?redirect=%2Fru%2Fsettings'));

    expect(mocks.storeOAuthState).toHaveBeenCalledWith(expect.any(String), expect.any(String), '/ru/settings');
  });

  it('refuses to record a destination that leaves the site', async () => {
    await GET(authorizeRequest('?redirect=https%3A%2F%2Fevil.test%2Fphish'));

    expect(mocks.storeOAuthState).toHaveBeenCalledWith(expect.any(String), expect.any(String), undefined);
  });

  it('marks the state cookie secure over HTTPS', async () => {
    process.env.USE_HTTPS = 'true';

    await GET(authorizeRequest());

    expect(jar.options.get(getOAuthStateCookieName())).toMatchObject({ secure: true });
  });

  it('issues a fresh state for every request instead of reusing one per address', async () => {
    const first = await GET(authorizeRequest());
    const second = await GET(authorizeRequest());

    expect(stateFromLocation(first.headers.get('location'))).not.toBe(
      stateFromLocation(second.headers.get('location'))
    );
    expect(mocks.storeOAuthState).toHaveBeenCalledTimes(2);
  });

  it('rejects a rate-limited request without storing a state', async () => {
    mocks.checkRateLimit.mockReturnValue({
      allowed: false,
      remaining: 0,
      resetAt: Date.now(),
      blockedUntil: Date.now(),
    });

    const response = await GET(authorizeRequest());

    expect(response.status).toBe(429);
    expect(mocks.storeOAuthState).not.toHaveBeenCalled();
    expect(jar.values.has(getOAuthStateCookieName())).toBe(false);
  });
});
