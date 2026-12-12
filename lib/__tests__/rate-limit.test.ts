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
});
