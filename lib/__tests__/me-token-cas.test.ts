/**
 * A session whose grant the provider refuses is dropped, but only the token the
 * request actually saw: a re-authorization that lands a fresh token while the
 * request is in flight must keep it.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';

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

describe('GET /api/auth/me with a revoked grant', () => {
  const account = 'user@example.test';
  let dataDir: string;
  let session: typeof import('@/lib/session');
  let tokenStore: InstanceType<typeof import('@/lib/oauth-token-store').OAuthTokenStore>;
  let meRoute: typeof import('@/app/api/auth/me/route');
  let oauthErrors: typeof import('@/lib/oauth-errors');

  beforeAll(async () => {
    dataDir = `/tmp/homemail-me-token-cas-${process.pid}-${Date.now()}`;
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
    session = await import('@/lib/session');
    const { OAuthTokenStore } = await import('@/lib/oauth-token-store');
    tokenStore = new OAuthTokenStore();
    meRoute = await import('@/app/api/auth/me/route');
    oauthErrors = await import('@/lib/oauth-errors');
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    cookieJar.clear();
    await fs.rm(dataDir, { recursive: true, force: true });
    await session.createSession(account, account);
    await tokenStore.saveToken(account, {
      accessToken: 'revoked-access-token',
      tokenType: 'Bearer',
      refreshToken: 'revoked-refresh-token',
    });
  });

  afterAll(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it('drops the token the request acted on when nothing replaced it', async () => {
    mocks.getAccount.mockRejectedValue(
      new oauthErrors.OAuthReauthorizationRequiredError('Refresh token rejected by the authorization server')
    );

    const response = await meRoute.GET();

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ requiresOAuth: true });
    await expect(tokenStore.getToken(account)).resolves.toBeNull();
  });

  it('keeps a token a re-authorization stored while the request was in flight', async () => {
    mocks.getAccount.mockImplementation(async () => {
      // A sign-in that finishes between the provider's refusal and the cleanup.
      await tokenStore.saveToken(account, {
        accessToken: 'fresh-access-token',
        tokenType: 'Bearer',
        refreshToken: 'fresh-refresh-token',
      });
      throw new oauthErrors.OAuthReauthorizationRequiredError(
        'Refresh token rejected by the authorization server'
      );
    });

    const response = await meRoute.GET();

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ requiresOAuth: true });
    await expect(tokenStore.getToken(account)).resolves.toMatchObject({
      accessToken: 'fresh-access-token',
      refreshToken: 'fresh-refresh-token',
    });
  });
});
