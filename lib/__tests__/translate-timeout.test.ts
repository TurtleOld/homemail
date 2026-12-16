import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { POST } from '@/app/api/translate/route';

/**
 * Builds a translation request.
 *
 * Args:
 *   body: Request body to send as JSON.
 *
 * Returns:
 *   The request the interface sends.
 */
function post(body: unknown) {
  return new NextRequest('https://app.example.test/api/translate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('/api/translate outbound request', () => {
  const originalProvider = process.env.TRANSLATE_PROVIDER;

  beforeEach(() => {
    process.env.TRANSLATE_PROVIDER = 'google';
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 29, resetAt: 0 });
  });

  afterEach(() => {
    if (originalProvider === undefined) {
      delete process.env.TRANSLATE_PROVIDER;
    } else {
      process.env.TRANSLATE_PROVIDER = originalProvider;
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('refuses a request over the translate limit', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const request = post({ text: 'привет', targetLang: 'en', provider: 'google' });

    const response = await POST(request);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('account-1:unknown', 'translate', request, 'unknown');
  });

  it('gives the translation request a timeout', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [[['hello']]],
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(post({ text: 'привет', targetLang: 'en', provider: 'google' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ translatedText: 'hello' });
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
  });
});
