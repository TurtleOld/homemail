/**
 * Sign-in, callback and sign-out all talk to the same authorization server, so
 * all three have to resolve the same discovery URL from the environment — and
 * none of them may build one out of an unset base URL.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { NextRequest } from 'next/server';

const PUBLIC_WELL_KNOWN = 'https://mail.example.test/.well-known/oauth-authorization-server';
const ACCOUNT_ID = 'acc-1';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-oauth-discovery-routes-${process.pid}-${Date.now()}`;
  process.env.DATA_DIR = dataDir;

  return {
    dataDir,
    discoveryUrls: [] as string[],
    failingDiscoveryUrls: new Set<string>(),
    oauthConfigs: [] as Array<{
      discoveryUrl: string;
      discoveryUrls?: string[];
      accountId: string;
    }>,
    storeOAuthState: vi.fn().mockResolvedValue(undefined),
    consumeOAuthState: vi.fn(),
    getToken: vi.fn(),
    saveToken: vi.fn().mockResolvedValue(undefined),
    deleteTokenIfMatches: vi.fn().mockResolvedValue(true),
    clearRefreshFailureCache: vi.fn(),
    createSession: vi.fn().mockResolvedValue('session-1'),
    getSession: vi.fn(),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    getAccountSettings: vi.fn().mockResolvedValue({ locale: { language: 'en' } }),
    revokeToken: vi.fn().mockResolvedValue(undefined),
    fetch: vi.fn(),
  };
});

vi.mock('@/lib/oauth-discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/oauth-discovery')>();
  return {
    ...actual,
    OAuthDiscovery: class {
      private readonly url: string;

      constructor(url: string) {
        this.url = url;
        mocks.discoveryUrls.push(url);
      }

      async discover() {
        if (mocks.failingDiscoveryUrls.has(this.url)) {
          throw new Error(`Discovery unavailable: ${this.url}`);
        }
        return {
          issuer: 'https://mail.example.test',
          authorization_endpoint: 'https://mail.example.test/oauth/authorize',
          token_endpoint: 'https://mail.example.test/oauth/token',
        };
      }
    },
  };
});

vi.mock('@/lib/oauth-state-store', () => ({
  storeOAuthState: mocks.storeOAuthState,
  consumeOAuthState: mocks.consumeOAuthState,
  isStateRecentlyConsumed: vi.fn().mockResolvedValue(false),
}));

vi.mock('@/lib/oauth-state-cookie', () => ({
  setOAuthStateCookie: vi.fn().mockResolvedValue(undefined),
  getOAuthStateCookie: vi.fn().mockResolvedValue('state-1'),
  isOAuthStateCookieMatch: () => true,
  clearOAuthStateCookie: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/oauth-token-store', () => ({
  withAccountTokenLock: async (
    _accountId: string,
    fn: () => Promise<unknown>
  ): Promise<unknown> => fn(),
  OAuthTokenStore: class {
    getToken = mocks.getToken;
    saveToken = mocks.saveToken;
    deleteTokenIfMatches = mocks.deleteTokenIfMatches;
  },
}));

vi.mock('@/lib/oauth-jmap-client', () => ({
  OAuthJMAPClient: class {
    constructor(config: { discoveryUrl: string; accountId: string }) {
      mocks.oauthConfigs.push(config);
    }

    revokeToken = mocks.revokeToken;
  },
  clearRefreshFailureCache: mocks.clearRefreshFailureCache,
}));

vi.mock('@/lib/session', () => ({
  createSession: mocks.createSession,
  getSession: mocks.getSession,
  deleteSession: mocks.deleteSession,
}));

vi.mock('@/lib/settings-store', () => ({
  getAccountSettings: mocks.getAccountSettings,
}));

vi.mock('@/providers/stalwart-jmap/jmap-client', () => ({
  JMAPClient: class {
    async getSession() {
      return {
        primaryAccounts: { mail: ACCOUNT_ID },
        accounts: { [ACCOUNT_ID]: { id: ACCOUNT_ID, name: 'user@example.test' } },
      };
    }
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/security-logger', () => ({
  SecurityLogger: { logLoginFailed: vi.fn(), logLoginSuccess: vi.fn(), logRateLimitRejected: vi.fn() },
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({
    allowed: true,
    remaining: 10,
    resetAt: Date.now() + 60_000,
    blockedUntil: undefined,
  }),
}));

import { GET as authorize } from '@/app/api/auth/oauth/authorize/route';
import { GET as callback } from '@/app/api/auth/oauth/callback/route';
import { POST as logout } from '@/app/api/auth/logout/route';
import { isAutoSortAccountPaused, pauseAutoSortAccount } from '@/lib/auto-sort-pause';

/** URL the authorize route used to discover endpoints. */
async function authorizeDiscoveryUrl(): Promise<string | undefined> {
  mocks.discoveryUrls.length = 0;
  const response = await authorize(
    new NextRequest('https://mail.example.test/api/auth/oauth/authorize')
  );
  expect(response.status).toBe(307);
  return mocks.discoveryUrls[0];
}

/** URL the callback route used to exchange the authorization code. */
async function callbackDiscoveryUrl(): Promise<string | undefined> {
  mocks.discoveryUrls.length = 0;
  const response = await callback(
    new NextRequest('https://mail.example.test/api/auth/oauth/callback?code=code-1&state=state-1')
  );
  expect(response.status).toBe(307);
  return mocks.discoveryUrls[0];
}

/** URL the logout route handed to the revocation client. */
async function logoutDiscoveryUrl(): Promise<string | undefined> {
  mocks.oauthConfigs.length = 0;
  const response = await logout(
    new NextRequest('https://mail.example.test/api/auth/logout', {
      method: 'POST',
      headers: {
        origin: 'https://mail.example.test',
        'x-forwarded-host': 'mail.example.test',
        'x-forwarded-proto': 'https',
      },
    })
  );
  expect(response.status).toBe(200);
  return mocks.oauthConfigs[0]?.discoveryUrl;
}

describe('OAuth discovery URL across the auth routes', () => {
  let storedDataDir: string;

  beforeEach(async () => {
    storedDataDir = mocks.dataDir;
    vi.clearAllMocks();
    mocks.discoveryUrls.length = 0;
    mocks.failingDiscoveryUrls.clear();
    mocks.oauthConfigs.length = 0;
    mocks.consumeOAuthState.mockResolvedValue({ codeVerifier: 'verifier-1' });
    mocks.getToken.mockResolvedValue({
      accountId: ACCOUNT_ID,
      accessToken: 'access-token',
      tokenType: 'Bearer',
      issuedAt: Date.now(),
    });
    mocks.getSession.mockResolvedValue({
      sessionId: 'sess_1',
      accountId: ACCOUNT_ID,
      email: 'user@example.test',
      expiresAt: Date.now() + 3_600_000,
      createdAt: Date.now(),
    });
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'access-token', token_type: 'Bearer', expires_in: 3600 }),
    });
    vi.stubGlobal('fetch', mocks.fetch);

    // The sign-out route decides about revocation by reading the stored session.
    await fs.mkdir(storedDataDir, { recursive: true });
    await fs.writeFile(
      path.join(storedDataDir, 'sessions.json'),
      JSON.stringify({
        sess_1: {
          sessionId: 'sess_1',
          accountId: ACCOUNT_ID,
          email: 'user@example.test',
          expiresAt: Date.now() + 3_600_000,
          cookieValue: 'cookie-1',
        },
      })
    );

    process.env.STALWART_PUBLIC_URL = 'https://mail.example.test';
    process.env.OAUTH_CLIENT_ID = 'mailclient';
    process.env.OAUTH_REDIRECT_URI = 'https://mail.example.test/api/auth/oauth/callback';
    process.env.NEXT_PUBLIC_APP_URL = 'https://mail.example.test';
    delete process.env.OAUTH_DISCOVERY_URL;
    delete process.env.STALWART_BASE_URL;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    delete process.env.OAUTH_DISCOVERY_URL;
    delete process.env.STALWART_BASE_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
    await fs.rm(storedDataDir, { recursive: true, force: true });
  });

  it('uses the public well-known document when no base URL is configured', async () => {
    expect(await authorizeDiscoveryUrl()).toBe(PUBLIC_WELL_KNOWN);
    expect(await callbackDiscoveryUrl()).toBe(PUBLIC_WELL_KNOWN);
    expect(await logoutDiscoveryUrl()).toBe(PUBLIC_WELL_KNOWN);
  });

  it('uses the explicitly configured discovery URL everywhere', async () => {
    process.env.OAUTH_DISCOVERY_URL = 'https://idp.example.test/metadata';
    process.env.STALWART_BASE_URL = 'http://stalwart:8080';

    expect(await authorizeDiscoveryUrl()).toBe('https://idp.example.test/metadata');
    expect(await callbackDiscoveryUrl()).toBe('https://idp.example.test/metadata');
    expect(await logoutDiscoveryUrl()).toBe('https://idp.example.test/metadata');
  });

  it('uses the internal well-known document when the server address is internal', async () => {
    process.env.STALWART_BASE_URL = 'http://stalwart:8080';

    const internal = 'http://stalwart:8080/.well-known/oauth-authorization-server';
    expect(await authorizeDiscoveryUrl()).toBe(internal);
    expect(await callbackDiscoveryUrl()).toBe(internal);
    expect(await logoutDiscoveryUrl()).toBe(internal);
  });

  it('falls back to the next discovery candidate in callback and logout', async () => {
    process.env.OAUTH_DISCOVERY_URL = 'https://first.example.test/metadata';
    process.env.STALWART_BASE_URL = 'http://stalwart:8080';
    mocks.failingDiscoveryUrls.add('https://first.example.test/metadata');

    mocks.discoveryUrls.length = 0;
    const callbackResponse = await callback(
      new NextRequest(
        'https://mail.example.test/api/auth/oauth/callback?code=code-1&state=state-1'
      )
    );

    expect(callbackResponse.status).toBe(307);
    expect(mocks.discoveryUrls).toEqual([
      'https://first.example.test/metadata',
      'http://stalwart:8080/.well-known/oauth-authorization-server',
    ]);

    mocks.oauthConfigs.length = 0;
    const logoutResponse = await logout(
      new NextRequest('https://mail.example.test/api/auth/logout', {
        method: 'POST',
        headers: {
          origin: 'https://mail.example.test',
          'x-forwarded-host': 'mail.example.test',
          'x-forwarded-proto': 'https',
        },
      })
    );

    expect(logoutResponse.status).toBe(200);
    expect(mocks.oauthConfigs[0]).toMatchObject({
      discoveryUrl: 'https://first.example.test/metadata',
      discoveryUrls: [
        'https://first.example.test/metadata',
        'http://stalwart:8080/.well-known/oauth-authorization-server',
        PUBLIC_WELL_KNOWN,
      ],
    });
  });

  it('clears the recorded refresh failure when the callback stores a new token', async () => {
    await callbackDiscoveryUrl();

    expect(mocks.saveToken).toHaveBeenCalledWith(
      ACCOUNT_ID,
      expect.objectContaining({ accessToken: 'access-token' })
    );
    expect(mocks.clearRefreshFailureCache).toHaveBeenCalledWith(ACCOUNT_ID);
  });

  it('resumes background auto-sort after the callback stores a new token', async () => {
    pauseAutoSortAccount(ACCOUNT_ID);

    await callbackDiscoveryUrl();

    expect(isAutoSortAccountPaused(ACCOUNT_ID)).toBe(false);
  });

});
