/**
 * A stored session can outlive the OAuth token it was created with — an
 * install upgraded from password login keeps its sessions, and a revoked grant
 * leaves one behind. Such a session must not lock the user out of sign-in.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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

describe('a session without an OAuth token', () => {
  let dataDir: string;
  let session: typeof import('@/lib/session');
  let storage: typeof import('@/lib/storage');
  let meRoute: typeof import('@/app/api/auth/me/route');
  let middleware: typeof import('@/middleware').middleware;
  let OAuthReauthorizationRequiredError: typeof import('@/lib/oauth-errors').OAuthReauthorizationRequiredError;

  beforeAll(async () => {
    dataDir = `/tmp/homemail-stale-session-${process.pid}-${Date.now()}`;
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
    session = await import('@/lib/session');
    storage = await import('@/lib/storage');
    meRoute = await import('@/app/api/auth/me/route');
    ({ middleware } = await import('@/middleware'));
    ({ OAuthReauthorizationRequiredError } = await import('@/lib/oauth-errors'));
  });

  afterAll(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  /**
   * Builds a request for the sign-in page that carries the current session cookie.
   *
   * Returns:
   *   The request a browser with the stored cookie would send.
   */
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

  it('is dropped, which leaves the sign-in page reachable', async () => {
    await session.createSession('user@example.test', 'user@example.test');
    mocks.getAccount.mockRejectedValue(new OAuthReauthorizationRequiredError());

    // While the unusable session exists the browser is sent away from sign-in,
    // which is what turned the stale session into a dead end.
    const before = await middleware(loginRequest());
    expect(before?.status).toBe(307);
    expect(before?.headers.get('location')).toMatch(/\/ru\/mail$/);

    const response = await meRoute.GET();

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ requiresOAuth: true });
    expect(cookieJar.has('mail_session')).toBe(false);
    expect((await storage.loadSessions()).size).toBe(0);

    const after = await middleware(loginRequest());
    expect(after?.status).toBe(200);
  });
});
