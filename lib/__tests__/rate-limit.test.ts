import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('checkRateLimit', () => {
  beforeEach(() => {
    vi.resetModules();
    // The bucket limits are read when the module is imported.
    process.env.RATE_LIMIT_BULK_MAX = '2';
    process.env.RATE_LIMIT_BULK_WINDOW = '60000';
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.RATE_LIMIT_BULK_MAX;
    delete process.env.RATE_LIMIT_BULK_WINDOW;
    delete process.env.RATE_LIMIT_DEFAULT_MAX;
  });

  it('allows the configured number of requests and refuses the next one', async () => {
    const { checkRateLimit } = await import('../rate-limit');

    expect(checkRateLimit('198.51.100.7', 'bulk').allowed).toBe(true);
    expect(checkRateLimit('198.51.100.7', 'bulk').allowed).toBe(true);

    const blocked = checkRateLimit('198.51.100.7', 'bulk');
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
  });

  it('counts each client separately', async () => {
    const { checkRateLimit } = await import('../rate-limit');

    checkRateLimit('198.51.100.8', 'bulk');
    checkRateLimit('198.51.100.8', 'bulk');

    expect(checkRateLimit('198.51.100.8', 'bulk').allowed).toBe(false);
    expect(checkRateLimit('198.51.100.9', 'bulk').allowed).toBe(true);
  });

  it('starts a fresh window once the old one expires', async () => {
    vi.useFakeTimers();
    const { checkRateLimit } = await import('../rate-limit');

    checkRateLimit('198.51.100.10', 'bulk');
    checkRateLimit('198.51.100.10', 'bulk');
    expect(checkRateLimit('198.51.100.10', 'bulk').allowed).toBe(false);

    vi.advanceTimersByTime(60_001);

    expect(checkRateLimit('198.51.100.10', 'bulk').allowed).toBe(true);
  });

  it('keeps active quotas and rejects new keys when the store is full', async () => {
    process.env.RATE_LIMIT_DEFAULT_MAX = '1';
    const { checkRateLimit } = await import('../rate-limit');

    for (let index = 0; index < 10_000; index += 1) {
      expect(checkRateLimit(`client-${index}`, 'cap_test').allowed).toBe(true);
    }

    expect(checkRateLimit('client-0', 'cap_test').allowed).toBe(false);
    expect(checkRateLimit('overflow-client', 'cap_test').allowed).toBe(false);
  });
});

describe('IP lists with separate client ip', () => {
  afterEach(() => {
    delete process.env.RATE_LIMIT_IP_WHITELIST;
    delete process.env.RATE_LIMIT_IP_BLACKLIST;
    delete process.env.RATE_LIMIT_DEFAULT_MAX;
    delete process.env.TRUST_PROXY;
  });

  it('applies the blacklist to the supplied ip instead of the composite key', async () => {
    process.env.RATE_LIMIT_IP_BLACKLIST = '203.0.113.50';
    vi.resetModules();
    const { checkRateLimit } = await import('../rate-limit');

    const result = checkRateLimit(
      'account-1:203.0.113.50',
      'cap_test',
      undefined,
      '203.0.113.50'
    );

    expect(result.allowed).toBe(false);
    expect(result.blockedUntil).toBeDefined();
  });

  it('falls back to the request client ip when no explicit ip is passed', async () => {
    process.env.RATE_LIMIT_IP_BLACKLIST = '203.0.113.60';
    process.env.TRUST_PROXY = 'true';
    vi.resetModules();
    const { checkRateLimit } = await import('../rate-limit');
    const request = new Request('https://app.example.test/api/example', {
      headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.60' },
    });

    const result = checkRateLimit('account-1:203.0.113.60', 'cap_test', request);

    expect(result.allowed).toBe(false);
    expect(result.blockedUntil).toBeDefined();
  });

  it('applies the whitelist from the request client ip when no explicit ip is passed', async () => {
    process.env.RATE_LIMIT_IP_WHITELIST = '203.0.113.61';
    process.env.TRUST_PROXY = 'true';
    vi.resetModules();
    const { checkRateLimit } = await import('../rate-limit');
    const request = new Request('https://app.example.test/api/example', {
      headers: { 'x-real-ip': '203.0.113.61' },
    });

    const result = checkRateLimit('account-1:203.0.113.61', 'cap_test', request);

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(Infinity);
  });

  it('applies the whitelist to the supplied ip instead of the composite key', async () => {
    process.env.RATE_LIMIT_IP_WHITELIST = '203.0.113.51';
    vi.resetModules();
    const { checkRateLimit } = await import('../rate-limit');

    const result = checkRateLimit(
      'account-1:203.0.113.51',
      'cap_test',
      undefined,
      '203.0.113.51'
    );

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(Infinity);
  });
});

describe('rate-limit cleanup timer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not keep the process alive with its cleanup timer', async () => {
    const handles: Array<{ unref: ReturnType<typeof vi.fn> }> = [];
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => {
      const handle = { unref: vi.fn() };
      handles.push(handle);
      return handle as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval);

    try {
      vi.resetModules();
      await import('../rate-limit');
      expect(handles.length).toBeGreaterThan(0);
      for (const handle of handles) {
        expect(handle.unref).toHaveBeenCalled();
      }
    } finally {
      setIntervalSpy.mockRestore();
    }
  });
});

describe('IP whitelist and blacklist CIDR matching', () => {
  afterEach(() => {
    delete process.env.RATE_LIMIT_IP_WHITELIST;
    delete process.env.RATE_LIMIT_IP_BLACKLIST;
  });

  async function importConfig(env: { whitelist?: string; blacklist?: string }) {
    vi.resetModules();
    if (env.whitelist !== undefined) {
      process.env.RATE_LIMIT_IP_WHITELIST = env.whitelist;
    }
    if (env.blacklist !== undefined) {
      process.env.RATE_LIMIT_IP_BLACKLIST = env.blacklist;
    }
    return import('../rate-limit-config');
  }

  it('matches only the IPv6 subnet named by the whitelist', async () => {
    const { isIpWhitelisted } = await importConfig({ whitelist: '2001:db8::/32' });

    expect(isIpWhitelisted('2001:db8::1')).toBe(true);
    expect(isIpWhitelisted('2001:db9::1')).toBe(false);
    expect(isIpWhitelisted('203.0.113.5')).toBe(false);
    expect(isIpWhitelisted('unknown')).toBe(false);
  });

  it('matches only the IPv6 subnet named by the blacklist', async () => {
    const { isIpBlacklisted } = await importConfig({ blacklist: '2001:db8::/32' });

    expect(isIpBlacklisted('2001:db8::1')).toBe(true);
    expect(isIpBlacklisted('2001:db9::1')).toBe(false);
    expect(isIpBlacklisted('203.0.113.5')).toBe(false);
    expect(isIpBlacklisted('unknown')).toBe(false);
  });

  it('treats /0 as every address of its own family only', async () => {
    const v4 = await importConfig({ whitelist: '0.0.0.0/0' });
    expect(v4.isIpWhitelisted('203.0.113.5')).toBe(true);
    expect(v4.isIpWhitelisted('2001:db8::1')).toBe(false);
    expect(v4.isIpWhitelisted('unknown')).toBe(false);

    const v6 = await importConfig({ blacklist: '::/0' });
    expect(v6.isIpBlacklisted('2001:db8::1')).toBe(true);
    expect(v6.isIpBlacklisted('203.0.113.5')).toBe(false);
    expect(v6.isIpBlacklisted('unknown')).toBe(false);
  });

  it('ignores invalid entries and invalid client addresses', async () => {
    const { isIpWhitelisted } = await importConfig({
      whitelist: 'not-an-ip, 10.0.0.0/33, 2001:db8::/129, 10.0.0.0/',
    });

    expect(isIpWhitelisted('10.0.0.1')).toBe(false);
    expect(isIpWhitelisted('not-an-ip')).toBe(false);
    expect(isIpWhitelisted('unknown')).toBe(false);
  });
});
