/**
 * A protected page is reached with its query string intact after sign-in, not
 * just its path: the folder and the search the user had open are part of where
 * they were.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  storeOAuthState: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('next-intl/middleware', () => ({
  default: () => () => new Response(null, { status: 200 }),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: () => undefined,
    set: vi.fn(),
    delete: vi.fn(),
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
        };
      }
    },
  };
});

vi.mock('@/lib/oauth-state-store', () => ({
  storeOAuthState: mocks.storeOAuthState,
}));

vi.mock('@/lib/oauth-state-cookie', () => ({
  setOAuthStateCookie: vi.fn(),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ allowed: true, remaining: 10, resetAt: Date.now() + 60_000 }),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/security-logger', () => ({
  SecurityLogger: { logRateLimitRejected: vi.fn(), logLoginFailed: vi.fn() },
}));

import { middleware } from '@/middleware';
import { GET as authorize } from '@/app/api/auth/oauth/authorize/route';

describe('sign-in keeps the page the user asked for', () => {
  beforeEach(() => {
    process.env.STALWART_BASE_URL = 'http://stalwart:8080';
    process.env.STALWART_PUBLIC_URL = 'https://mail.example.test';
    process.env.OAUTH_CLIENT_ID = 'mailclient';
    process.env.OAUTH_REDIRECT_URI = 'https://mail.example.test/api/auth/oauth/callback';
    process.env.NEXT_PUBLIC_APP_URL = 'https://mail.example.test';
    mocks.storeOAuthState.mockClear();
  });

  it('carries the folder and the search through the OAuth flow', async () => {
    const protectedRequest = new NextRequest(
      'https://mail.example.test/ru/mail?folder=archive&q=test'
    );

    const bounce = await middleware(protectedRequest);
    const loginUrl = new URL(bounce?.headers.get('location') as string);
    const requested = loginUrl.searchParams.get('redirect');

    expect(loginUrl.pathname).toBe('/ru/login');
    expect(requested).toBe('/ru/mail?folder=archive&q=test');

    await authorize(
      new NextRequest(
        `https://mail.example.test/api/auth/oauth/authorize?redirect=${encodeURIComponent(requested as string)}`
      )
    );

    expect(mocks.storeOAuthState).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      '/ru/mail?folder=archive&q=test'
    );
  });

  it('keeps a query value that only looks absolute', async () => {
    const protectedRequest = new NextRequest('https://mail.example.test/ru/settings?next=//evil.test');

    const bounce = await middleware(protectedRequest);
    const loginUrl = new URL(bounce?.headers.get('location') as string);

    expect(loginUrl.searchParams.get('redirect')).toBe('/ru/settings?next=//evil.test');

    await authorize(
      new NextRequest(
        `https://mail.example.test/api/auth/oauth/authorize?redirect=${encodeURIComponent(
          loginUrl.searchParams.get('redirect') as string
        )}`
      )
    );

    expect(mocks.storeOAuthState).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      '/ru/settings?next=//evil.test'
    );
  });
});
