/**
 * Classification of provider failures: only a definitively dead credential may
 * sign a user out. A network error or a 5xx has to leave the session alone.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { NextRequest } from 'next/server';

const cookieJar = vi.hoisted(() => new Map<string, string>());

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set: (name: string, value: string) => {
      if (value === '') {
        cookieJar.delete(name);
      } else {
        cookieJar.set(name, value);
      }
    },
    delete: (name: string) => {
      cookieJar.delete(name);
    },
  }),
}));

const mocks = vi.hoisted(() => ({ getAccount: vi.fn() }));

vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: () => ({ getAccount: mocks.getAccount }),
}));

vi.mock('next-intl/middleware', () => ({
  default: () => () => new Response(null, { status: 200 }),
}));

describe('a session whose grant the provider refuses', () => {
  let dataDir: string;
  let session: typeof import('@/lib/session');
  let storage: typeof import('@/lib/storage');
  let tokenStore: InstanceType<typeof import('@/lib/oauth-token-store').OAuthTokenStore>;
  let meRoute: typeof import('@/app/api/auth/me/route');
  let middleware: typeof import('@/middleware').middleware;
  let oauthErrors: typeof import('@/lib/oauth-errors');
  const account = 'user@example.test';

  beforeAll(async () => {
    dataDir = `/tmp/homemail-grant-${process.pid}-${Date.now()}`;
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
    session = await import('@/lib/session');
    storage = await import('@/lib/storage');
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    tokenStore = new OAuthTokenStore();
    meRoute = await import('@/app/api/auth/me/route');
    ({ middleware } = await import('@/middleware'));
    oauthErrors = await import('@/lib/oauth-errors');
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    cookieJar.clear();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  /** Start a session holding a still-stored token, as a revoked grant looks. */
  async function signedInWithStoredToken(): Promise<void> {
    await session.createSession(account, account);
    await tokenStore.saveToken(account, {
      accessToken: 'revoked-or-stale-token',
      tokenType: 'Bearer',
      refreshToken: 'refresh-token',
    });
  }

  /** Build a request for the sign-in page that carries the current session cookie. */
  function loginRequest(): NextRequest {
    const cookie = cookieJar.get('mail_session');
    return new NextRequest('https://mail.example.test/ru/login', {
      headers: {
        'x-forwarded-host': 'mail.example.test',
        'x-forwarded-proto': 'https',
        ...(cookie ? { cookie: `mail_session=${cookie}` } : {}),
      },
    });
  }

  it('clears the session and the stored token so sign-in is reachable again', async () => {
    await signedInWithStoredToken();
    mocks.getAccount.mockRejectedValue(
      new oauthErrors.OAuthReauthorizationRequiredError('Refreshed token was rejected by the server')
    );

    const blocked = await middleware(loginRequest());
    expect(blocked?.status).toBe(307);

    const response = await meRoute.GET();

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ requiresOAuth: true });
    expect(cookieJar.has('mail_session')).toBe(false);
    expect((await storage.loadSessions()).size).toBe(0);
    expect(await tokenStore.getToken(account)).toBeNull();
    expect((await middleware(loginRequest()))?.status).toBe(200);
  });

  it('keeps the session when the provider fails transiently', async () => {
    await signedInWithStoredToken();
    mocks.getAccount.mockRejectedValue(new Error('JMAP discovery failed: 503 Service Unavailable'));

    const response = await meRoute.GET();

    expect(response.status).toBe(502);
    expect(cookieJar.has('mail_session')).toBe(true);
    expect((await storage.loadSessions()).size).toBe(1);
    expect(await tokenStore.getToken(account)).not.toBeNull();
    // The session still owns protected routes, so the user is not bounced to
    // sign-in over an outage that a retry can survive.
    expect((await middleware(loginRequest()))?.status).toBe(307);
  });

  it('keeps the session when the provider cannot be reached at all', async () => {
    await signedInWithStoredToken();
    mocks.getAccount.mockRejectedValue(new TypeError('fetch failed'));

    const response = await meRoute.GET();

    expect(response.status).toBe(502);
    expect(cookieJar.has('mail_session')).toBe(true);
    expect((await storage.loadSessions()).size).toBe(1);
  });
});
