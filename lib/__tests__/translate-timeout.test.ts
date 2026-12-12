import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));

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
  beforeEach(() => {
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('gives the translation request a timeout', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [[['hello']]],
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(post({ text: 'привет', targetLang: 'en' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ translatedText: 'hello' });
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
  });
});
