import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it } from 'vitest';
import { validateOrigin } from '../csrf';

const PUBLIC_ORIGIN = 'https://mail.example.test';

function request(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`${PUBLIC_ORIGIN}/api/auth/logout`, { method: 'POST', headers });
}

describe('validateOrigin', () => {
  const originalAppUrl = process.env.NEXT_PUBLIC_APP_URL;
  const originalAllowed = process.env.ALLOWED_ORIGIN_HOSTS;

  afterEach(() => {
    for (const [name, value] of [
      ['NEXT_PUBLIC_APP_URL', originalAppUrl],
      ['ALLOWED_ORIGIN_HOSTS', originalAllowed],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  it('accepts a request from its own origin', () => {
    expect(validateOrigin(request({ origin: PUBLIC_ORIGIN }))).toBe(true);
    expect(validateOrigin(request({ referer: `${PUBLIC_ORIGIN}/ru/mail` }))).toBe(true);
  });

  it('rejects a request from another host', () => {
    expect(validateOrigin(request({ origin: 'https://evil.test' }))).toBe(false);
  });

  it('rejects another port on the same host', () => {
    expect(validateOrigin(request({ origin: 'https://mail.example.test:8443' }))).toBe(false);
  });

  it('rejects another scheme on the same host', () => {
    expect(validateOrigin(request({ origin: 'http://mail.example.test' }))).toBe(false);
  });

  it('rejects a cross-site browser request before reading the origin', () => {
    expect(validateOrigin(request({ origin: PUBLIC_ORIGIN, 'sec-fetch-site': 'cross-site' }))).toBe(
      false
    );
  });

  it('rejects a request that carries neither origin nor referer', () => {
    expect(validateOrigin(request())).toBe(false);
  });

  it('uses the configured public URL as the expected origin', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://mail.example.test:8443';

    expect(validateOrigin(request({ origin: 'https://mail.example.test:8443' }))).toBe(true);
    expect(validateOrigin(request({ origin: PUBLIC_ORIGIN }))).toBe(false);
  });

  it('accepts an origin listed in ALLOWED_ORIGIN_HOSTS', () => {
    process.env.ALLOWED_ORIGIN_HOSTS = 'mail.internal.test';

    expect(validateOrigin(request({ origin: 'https://mail.internal.test' }))).toBe(true);
    expect(validateOrigin(request({ origin: 'https://other.internal.test' }))).toBe(false);
  });
});
