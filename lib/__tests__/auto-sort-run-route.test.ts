/**
 * Request boundaries of POST /api/mail/filters/rules/auto-sort/run.
 *
 * The manual trigger runs in the background, only for the authenticated
 * account, and spends a rate-limit token before starting any work.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  processAutoSortRules: vi.fn(),
  checkRateLimit: vi.fn(),
  logRateLimitExceeded: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/scripts/process-auto-sort-rules', () => ({
  processAutoSortRules: mocks.processAutoSortRules,
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/security-logger', () => ({
  SecurityLogger: { logRateLimitExceeded: mocks.logRateLimitExceeded },
}));
vi.mock('@/lib/client-ip', () => ({ getClientIp: () => '203.0.113.10' }));

import { POST } from '@/app/api/mail/filters/rules/auto-sort/run/route';

function runRequest() {
  return new NextRequest('https://app.example.test/api/mail/filters/rules/auto-sort/run', {
    method: 'POST',
  });
}

describe('POST /api/mail/filters/rules/auto-sort/run', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 4, resetAt: 1234 });
    mocks.processAutoSortRules.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env.RATE_LIMIT_AUTO_SORT_RUN_MAX;
    delete process.env.RATE_LIMIT_AUTO_SORT_RUN_WINDOW;
    vi.clearAllMocks();
  });

  it('rejects an unauthenticated trigger', async () => {
    mocks.getSession.mockResolvedValue(null);

    const response = await POST(runRequest());

    expect(response.status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.processAutoSortRules).not.toHaveBeenCalled();
  });

  it('starts auto-sort for the session account without waiting for the scan', async () => {
    let release: (() => void) | undefined;
    mocks.processAutoSortRules.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );

    const response = await Promise.race([
      POST(runRequest()),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('request blocked on auto-sort scan')), 1000)
      ),
    ]);

    expect(response.status).toBe(200);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      'account-1:203.0.113.10',
      'auto_sort_run',
      expect.anything(),
      '203.0.113.10'
    );
    expect(mocks.processAutoSortRules).toHaveBeenCalledWith('account-1');
    release?.();
    await Promise.resolve();
  });

  it('returns 429 when the trigger exceeds the rate limit', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });

    const response = await POST(runRequest());

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.processAutoSortRules).not.toHaveBeenCalled();
  });

  it('returns 429 on the sixth request through the real rate limiter', async () => {
    process.env.RATE_LIMIT_AUTO_SORT_RUN_MAX = '5';
    process.env.RATE_LIMIT_AUTO_SORT_RUN_WINDOW = '60000';
    vi.resetModules();
    vi.doUnmock('@/lib/rate-limit');
    const { POST: realLimiterPost } = await import(
      '@/app/api/mail/filters/rules/auto-sort/run/route'
    );
    mocks.getSession.mockResolvedValue({ accountId: 'real-limit-account' });
    mocks.processAutoSortRules.mockResolvedValue(undefined);

    for (let i = 0; i < 5; i++) {
      const response = await realLimiterPost(runRequest());
      expect(response.status).toBe(200);
    }
    expect(mocks.processAutoSortRules).toHaveBeenCalledTimes(5);
    mocks.processAutoSortRules.mockClear();

    const sixth = await realLimiterPost(runRequest());

    expect(sixth.status).toBe(429);
    expect(mocks.processAutoSortRules).not.toHaveBeenCalled();
    expect(mocks.logRateLimitExceeded).toHaveBeenCalledOnce();
  });
});
