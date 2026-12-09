import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPublicUrl, getPublicBaseUrl } from '../public-url';

// The app always sees its internal address on this request; the public one can
// only come from configuration or from a trusted proxy.
const INTERNAL_REQUEST_URL = 'http://webmail:3000/api/auth/oauth/callback';

function request(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(INTERNAL_REQUEST_URL, { headers });
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

describe('getPublicBaseUrl', () => {
  const originalAppUrl = process.env.NEXT_PUBLIC_APP_URL;
  const originalTrustProxy = process.env.TRUST_PROXY;

  afterEach(() => {
    restore('NEXT_PUBLIC_APP_URL', originalAppUrl);
    restore('TRUST_PROXY', originalTrustProxy);
  });

  it('prefers the configured public URL over forwarded headers', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://mail.example.test';
    process.env.TRUST_PROXY = 'true';

    const headers = { 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'https' };

    expect(getPublicBaseUrl(request(headers))).toBe('https://mail.example.test');
  });

  it('ignores forwarded headers when TRUST_PROXY is not set', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.TRUST_PROXY;

    const headers = { 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'https' };

    expect(getPublicBaseUrl(request(headers))).toBe('http://webmail:3000');
  });

  it('uses only the first hop of the forwarded headers behind a trusted proxy', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    process.env.TRUST_PROXY = 'true';

    const headers = {
      'x-forwarded-host': 'mail.example.test, evil.test',
      'x-forwarded-proto': 'https, http',
    };

    expect(getPublicBaseUrl(request(headers))).toBe('https://mail.example.test');
  });

  it('rejects a forwarded scheme that is not http or https', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    process.env.TRUST_PROXY = 'true';

    const headers = { 'x-forwarded-host': 'mail.example.test', 'x-forwarded-proto': 'javascript' };

    expect(getPublicBaseUrl(request(headers))).toBe('http://webmail:3000');
  });

  it('rejects a forwarded host that does not parse as a host', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    process.env.TRUST_PROXY = 'true';

    const badPort = {
      'x-forwarded-host': 'mail.example.test:not-a-port',
      'x-forwarded-proto': 'https',
    };
    const injected = { 'x-forwarded-host': 'mail .example.test', 'x-forwarded-proto': 'https' };

    expect(getPublicBaseUrl(request(badPort))).toBe('http://webmail:3000');
    expect(getPublicBaseUrl(request(injected))).toBe('http://webmail:3000');
  });

  it('rejects a forwarded scheme that is not exactly http or https', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    process.env.TRUST_PROXY = 'true';

    for (const proto of ['HTTPS', 'ftp', 'https:']) {
      const headers = { 'x-forwarded-host': 'mail.example.test', 'x-forwarded-proto': proto };
      expect(getPublicBaseUrl(request(headers))).toBe('http://webmail:3000');
    }
  });

  it('rejects a forwarded host that is not hostname[:port]', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    process.env.TRUST_PROXY = 'true';

    const hosts = [
      'evil.test@mail.example.test',
      'mail.example.test/path',
      'mail.example.test?x=1',
      'mail.example.test#fragment',
      'mail.example.test:99999',
      '',
    ];

    for (const host of hosts) {
      const headers = { 'x-forwarded-host': host, 'x-forwarded-proto': 'https' };
      expect(getPublicBaseUrl(request(headers))).toBe('http://webmail:3000');
    }
  });

  it('falls back instead of returning a broken IPv6 origin', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    process.env.TRUST_PROXY = 'true';

    const broken = { 'x-forwarded-host': '[:::1]', 'x-forwarded-proto': 'https' };

    expect(getPublicBaseUrl(request(broken))).toBe('http://webmail:3000');
  });

  it('keeps a valid IPv6 forwarded host', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    process.env.TRUST_PROXY = 'true';

    const headers = { 'x-forwarded-host': '[2001:db8::1]', 'x-forwarded-proto': 'https' };

    expect(getPublicBaseUrl(request(headers))).toBe('https://[2001:db8::1]');
  });

  it('keeps a valid forwarded port', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    process.env.TRUST_PROXY = 'true';

    const headers = { 'x-forwarded-host': 'mail.example.test:8443', 'x-forwarded-proto': 'https' };

    expect(getPublicBaseUrl(request(headers))).toBe('https://mail.example.test:8443');
  });

  it('ignores an unusable NEXT_PUBLIC_APP_URL', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'javascript:alert(1)';
    delete process.env.TRUST_PROXY;

    expect(getPublicBaseUrl(request())).toBe('http://webmail:3000');
  });

  it('keeps the path when building a public URL', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://mail.example.test';

    expect(buildPublicUrl('/login', request()).toString()).toBe('https://mail.example.test/login');
  });
});
