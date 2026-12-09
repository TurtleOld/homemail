import { afterEach, describe, expect, it } from 'vitest';
import { getClientIp } from '../client-ip';

function request(headers: Record<string, string> = {}): Request {
  return new Request('https://mail.example.test/api/auth/login', { headers });
}

describe('getClientIp', () => {
  const originalTrustProxy = process.env.TRUST_PROXY;

  afterEach(() => {
    if (originalTrustProxy === undefined) {
      delete process.env.TRUST_PROXY;
    } else {
      process.env.TRUST_PROXY = originalTrustProxy;
    }
  });

  it('ignores proxy headers when TRUST_PROXY is not set', () => {
    delete process.env.TRUST_PROXY;

    expect(
      getClientIp(request({ 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9' }))
    ).toBe('unknown');
  });

  it('ignores proxy headers when TRUST_PROXY is false', () => {
    process.env.TRUST_PROXY = 'false';

    expect(getClientIp(request({ 'x-real-ip': '203.0.113.9' }))).toBe('unknown');
  });

  it('uses the rightmost X-Forwarded-For hop the proxy appended', () => {
    process.env.TRUST_PROXY = 'true';

    // Everything left of the last entry is whatever the client sent.
    expect(getClientIp(request({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }))).toBe('203.0.113.9');
  });

  it('uses X-Real-Ip when the proxy sends no X-Forwarded-For', () => {
    process.env.TRUST_PROXY = 'true';

    expect(getClientIp(request({ 'x-real-ip': '203.0.113.9' }))).toBe('203.0.113.9');
  });

  it('returns unknown when the trusted proxy supplied no address', () => {
    process.env.TRUST_PROXY = 'true';

    expect(getClientIp(request())).toBe('unknown');
  });
});
