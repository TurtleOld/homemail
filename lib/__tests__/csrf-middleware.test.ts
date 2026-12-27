import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('next-intl/middleware', () => ({ default: () => () => undefined }));

import { middleware } from '@/middleware';

const APP_ORIGIN = 'https://mail.example.test';

function apiRequest(
  path: string,
  method: string,
  options: { headers?: Record<string, string> } = {}
) {
  return new NextRequest(`${APP_ORIGIN}${path}`, {
    method,
    headers: {
      origin: APP_ORIGIN,
      'x-forwarded-host': 'mail.example.test',
      'x-forwarded-proto': 'https',
      cookie: 'mail_session=session-token; csrf_token=cookie-token',
      ...options.headers,
    },
  });
}

function pageRequest(path: string, cookie?: string) {
  return new NextRequest(`${APP_ORIGIN}${path}`, {
    headers: {
      'x-forwarded-host': 'mail.example.test',
      'x-forwarded-proto': 'https',
      ...(cookie ? { cookie } : {}),
    },
  });
}

describe('middleware CSRF guard', () => {
  it('rejects a mutating API request without an x-csrf-token header', async () => {
    const response = await middleware(apiRequest('/api/settings/hotkeys', 'POST'));

    expect(response.status).toBe(403);
  });

  it('rejects a mutating API request whose token does not match the cookie', async () => {
    const response = await middleware(
      apiRequest('/api/contacts', 'POST', { headers: { 'x-csrf-token': 'other-token' } })
    );

    expect(response.status).toBe(403);
  });

  it('rejects a mutating API request when the CSRF cookie is missing', async () => {
    const response = await middleware(
      apiRequest('/api/contacts', 'POST', {
        headers: { cookie: 'mail_session=session-token', 'x-csrf-token': 'cookie-token' },
      })
    );

    expect(response.status).toBe(403);
  });

  it('rejects a same-site request from another origin even with a valid token', async () => {
    const response = await middleware(
      apiRequest('/api/contacts', 'POST', {
        headers: { 'x-csrf-token': 'cookie-token', origin: 'https://other.example' },
      })
    );

    expect(response.status).toBe(403);
  });

  it('accepts a mutating API request with a matching token', async () => {
    const response = await middleware(
      apiRequest('/api/contacts', 'POST', { headers: { 'x-csrf-token': 'cookie-token' } })
    );

    expect(response.status).toBe(200);
  });

  it('rejects a valid token from a cross-site request', async () => {
    const response = await middleware(
      apiRequest('/api/contacts', 'POST', {
        headers: { 'x-csrf-token': 'cookie-token', 'sec-fetch-site': 'cross-site' },
      })
    );

    expect(response.status).toBe(403);
  });

  it('does not require a token for safe methods', async () => {
    const response = await middleware(apiRequest('/api/contacts', 'GET'));

    expect(response.status).toBe(200);
  });

  it('does not require a token for auth, mobile and FCM push relay API routes', async () => {
    const [authResponse, mobileResponse, fcmRegisterResponse, fcmHookResponse] = await Promise.all([
      middleware(apiRequest('/api/auth/logout', 'POST')),
      middleware(apiRequest('/api/mobile/ntfy/poll', 'POST')),
      middleware(
        new NextRequest(`${APP_ORIGIN}/api/push/fcm/register`, {
          method: 'POST',
          headers: { Authorization: 'Bearer token' },
        })
      ),
      middleware(
        new NextRequest(`${APP_ORIGIN}/api/push/fcm/hook/${'a'.repeat(64)}`, {
          method: 'POST',
        })
      ),
    ]);

    expect(authResponse.status).toBe(200);
    expect(mobileResponse.status).toBe(200);
    expect(fcmRegisterResponse.status).toBe(200);
    expect(fcmHookResponse.status).toBe(200);
  });

  it('accepts CSP violation reports sent by the browser without a token or session', async () => {
    const response = await middleware(
      new NextRequest(`${APP_ORIGIN}/api/csp-report`, { method: 'POST' })
    );

    expect(response.status).toBe(200);
  });
});

describe('middleware page protection', () => {
  const originalTrustProxy = process.env.TRUST_PROXY;
  const originalUseHttps = process.env.USE_HTTPS;

  afterEach(() => {
    if (originalTrustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = originalTrustProxy;
    if (originalUseHttps === undefined) delete process.env.USE_HTTPS;
    else process.env.USE_HTTPS = originalUseHttps;
  });

  it.each(['/ru/contacts', '/en/contacts'])('sets the CSRF cookie on direct navigation to %s', async (path) => {
    const response = await middleware(pageRequest(path, 'mail_session=session-token'));

    expect(response.status).toBe(200);
    expect(response.cookies.get('csrf_token')?.value).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(['/ru/contacts', '/en/contacts'])('redirects an anonymous visitor of %s to sign-in', async (path) => {
    const response = await middleware(pageRequest(path));
    const loginUrl = new URL(response.headers.get('location') as string);

    expect(response.status).toBe(307);
    expect(loginUrl.pathname).toBe(`${path.slice(0, 3)}/login`);
    expect(loginUrl.searchParams.get('redirect')).toBe(path);
  });

  it('ignores X-Forwarded-Proto for the Secure flag without TRUST_PROXY', async () => {
    delete process.env.TRUST_PROXY;
    delete process.env.USE_HTTPS;

    const response = await middleware(pageRequest('/ru/mail', 'mail_session=session-token'));
    const setCookie = response.headers.get('set-cookie') ?? '';

    expect(response.cookies.get('csrf_token')?.value).toBeTruthy();
    expect(setCookie).not.toMatch(/;\s*Secure\b/i);
  });

  it('uses the trusted X-Forwarded-Proto for the Secure flag when TRUST_PROXY is enabled', async () => {
    process.env.TRUST_PROXY = 'true';
    delete process.env.USE_HTTPS;

    const response = await middleware(pageRequest('/ru/mail', 'mail_session=session-token'));
    const setCookie = response.headers.get('set-cookie') ?? '';

    expect(response.cookies.get('csrf_token')?.value).toBeTruthy();
    expect(setCookie).toMatch(/;\s*Secure\b/i);
  });

  it('accepts contact create, update and delete with the token from GET /ru/contacts', async () => {
    const pageResponse = await middleware(pageRequest('/ru/contacts', 'mail_session=session-token'));
    const token = pageResponse.cookies.get('csrf_token')?.value;
    expect(token).toBeTruthy();

    const cookie = `mail_session=session-token; csrf_token=${token}`;
    for (const [method, path] of [
      ['POST', '/api/contacts'],
      ['PUT', '/api/contacts/contact_1'],
      ['DELETE', '/api/contacts/contact_1'],
    ] as const) {
      const response = await middleware(
        apiRequest(path, method, {
          headers: { cookie, 'x-csrf-token': token as string },
        })
      );

      expect(response.status, `${method} ${path}`).toBe(200);
    }
  });
});

describe('middleware runtime security headers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('adds HSTS and upgrade-insecure-requests when USE_HTTPS is enabled at runtime', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('USE_HTTPS', 'true');

    const response = await middleware(apiRequest('/api/health', 'GET'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';

    expect(response.headers.get('Strict-Transport-Security')).toBe(
      'max-age=31536000; includeSubDomains; preload'
    );
    expect(csp).toContain('upgrade-insecure-requests');
    expect(csp).toContain("frame-src 'self' blob:");
    expect(csp).toContain("img-src 'self' data: blob:");
  });

  it('omits HSTS and upgrade-insecure-requests when USE_HTTPS is not enabled', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('USE_HTTPS', 'false');

    const response = await middleware(apiRequest('/api/health', 'GET'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';

    expect(response.headers.get('Strict-Transport-Security')).toBeNull();
    expect(csp).toContain("frame-src 'self' blob:");
    expect(csp).not.toContain('upgrade-insecure-requests');
  });
});
