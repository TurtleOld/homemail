/**
 * Regression tests for the SSRF bypasses reported in #160: bracketed IPv6
 * literals, `0.0.0.0`, and fail-open DNS resolution.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const lookup = vi.hoisted(() => vi.fn());

vi.mock('node:dns/promises', () => ({ lookup }));

import { isHttpsUrl, normalizeHttpsUrl, validateUrl } from '@/lib/url-validator';
import { SecurityLogger } from '@/lib/security-logger';

describe('validateUrl', () => {
  beforeEach(() => {
    lookup.mockReset();
    lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  });

  it('rejects loopback, unspecified, link-local, and bracketed IPv6 literals', async () => {
    for (const url of [
      'http://[::1]/',
      'http://[0:0:0:0:0:0:0:1]/',
      'http://0.0.0.0/',
      'http://127.0.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/',
      'http://10.1.2.3/',
    ]) {
      const result = await validateUrl(url);
      expect(result.valid, url).toBe(false);
    }
  });

  it('rejects non-http protocols', async () => {
    await expect(validateUrl('file:///etc/passwd')).resolves.toMatchObject({ valid: false });
    await expect(validateUrl('gopher://example.com/')).resolves.toMatchObject({ valid: false });
  });

  it('fails closed when DNS resolution fails', async () => {
    lookup.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));

    const result = await validateUrl('https://internal.example/');
    expect(result.valid).toBe(false);
  });

  it('rejects a hostname that resolves to a private address among several', async () => {
    lookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);

    await expect(validateUrl('https://mixed.example/')).resolves.toMatchObject({ valid: false });
  });

  it('accepts a hostname that resolves to public addresses', async () => {
    await expect(validateUrl('https://public.example/')).resolves.toMatchObject({ valid: true });
    expect(lookup).toHaveBeenCalledWith('public.example', { all: true, verbatim: true });
  });

  it('accepts literal public addresses without a DNS round trip', async () => {
    await expect(validateUrl('https://93.184.216.34/')).resolves.toMatchObject({ valid: true });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('logs the SSRF attempt and reports the resolved address of a private host', async () => {
    const logSsrfAttempt = vi.spyOn(SecurityLogger, 'logSsrfAttempt').mockImplementation(() => {});
    lookup.mockResolvedValue([{ address: '10.0.0.7', family: 4 }]);
    const request = new Request('https://app.example.test/api/fetch');

    const result = await validateUrl('https://internal.example/', request);

    expect(result).toMatchObject({ valid: false, resolvedIp: '10.0.0.7' });
    expect(logSsrfAttempt).toHaveBeenCalledWith(
      request,
      'https://internal.example/',
      expect.objectContaining({ reason: 'DNS resolves to private IP address', resolvedIp: '10.0.0.7' }),
    );
    logSsrfAttempt.mockRestore();
  });

  it('logs the SSRF attempt when DNS resolution fails', async () => {
    const logSsrfAttempt = vi.spyOn(SecurityLogger, 'logSsrfAttempt').mockImplementation(() => {});
    lookup.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
    const request = new Request('https://app.example.test/api/fetch');

    await validateUrl('https://internal.example/', request);

    expect(logSsrfAttempt).toHaveBeenCalledWith(
      request,
      'https://internal.example/',
      expect.objectContaining({ reason: 'DNS lookup failed' }),
    );
    logSsrfAttempt.mockRestore();
  });
});

describe('validateUrl with ALLOWED_DOCKER_NETWORKS', () => {
  /**
   * Validates a URL with a fresh module instance loaded under the given
   * environment value, so the allowlist is parsed from that value.
   *
   * Args:
   *   networks: Value for `ALLOWED_DOCKER_NETWORKS`.
   *   url: URL to validate.
   *
   * Returns:
   *   The validation result.
   */
  async function validateWithNetworks(networks: string, url: string) {
    vi.resetModules();
    if (networks === '') {
      delete process.env.ALLOWED_DOCKER_NETWORKS;
    } else {
      process.env.ALLOWED_DOCKER_NETWORKS = networks;
    }
    const { validateUrl: freshValidateUrl } = await import('@/lib/url-validator');
    // Every case here is a literal address, so no DNS mock result matters.
    lookup.mockResolvedValue([]);
    return freshValidateUrl(url);
  }

  it('allows an address inside a declared CIDR block', async () => {
    await expect(validateWithNetworks('172.16.0.0/12', 'http://172.16.0.5/')).resolves.toMatchObject({ valid: true });
    await expect(validateWithNetworks('10.0.0.0/8', 'http://10.1.2.3/')).resolves.toMatchObject({ valid: true });
  });

  it('allows an IPv6 block only for IPv6 addresses', async () => {
    await expect(validateWithNetworks('::1/128', 'http://[::1]/')).resolves.toMatchObject({ valid: true });
    await expect(validateWithNetworks('10.0.0.0/8', 'http://[fd00::1]/')).resolves.toMatchObject({ valid: false });
  });

  it('treats a bare address as an exact host, not a string prefix', async () => {
    await expect(validateWithNetworks('10.1', 'http://10.1.2.3/')).resolves.toMatchObject({ valid: false });
    await expect(validateWithNetworks('10.1.2.3', 'http://10.1.2.3/')).resolves.toMatchObject({ valid: true });
  });

  it('ignores empty entries and impossible masks', async () => {
    await expect(validateWithNetworks(' , 10.0.0.0/8 ,', 'http://10.1.2.3/')).resolves.toMatchObject({ valid: true });
    await expect(validateWithNetworks('10.0.0.0/99', 'http://10.0.0.5/')).resolves.toMatchObject({ valid: false });
    await expect(validateWithNetworks('10.0.0.0/x', 'http://10.0.0.5/')).resolves.toMatchObject({ valid: false });
  });

  it('does not read an empty mask as a zero-length prefix', async () => {
    await expect(validateWithNetworks('10.0.0.0/', 'http://192.168.1.1/')).resolves.toMatchObject({ valid: false });
  });

  it('does not honour the allowlist when it is unset', async () => {
    await expect(validateWithNetworks('', 'http://10.1.2.3/')).resolves.toMatchObject({ valid: false });
  });
});

describe('isHttpsUrl', () => {
  it('accepts only absolute https URLs', () => {
    expect(isHttpsUrl('https://example.com/unsubscribe?id=1')).toBe(true);
    expect(isHttpsUrl('http://example.com/unsubscribe')).toBe(false);
    expect(isHttpsUrl('mailto:list@example.com')).toBe(false);
    expect(isHttpsUrl('//example.com/unsubscribe')).toBe(false);
    expect(isHttpsUrl('not a url')).toBe(false);
  });
});

describe('normalizeHttpsUrl', () => {
  it('returns the serialized absolute URL', () => {
    expect(normalizeHttpsUrl('https://Example.TEST/Unsubscribe?id=1')).toBe(
      'https://example.test/Unsubscribe?id=1',
    );
    expect(normalizeHttpsUrl('https://example.test/a b')).toBe('https://example.test/a%20b');
  });

  it('rejects anything that is not an absolute https URL', () => {
    expect(normalizeHttpsUrl('http://example.test/')).toBeNull();
    expect(normalizeHttpsUrl('mailto:list@example.test')).toBeNull();
    expect(normalizeHttpsUrl('/relative/path')).toBeNull();
    expect(normalizeHttpsUrl('not a url')).toBeNull();
  });
});
