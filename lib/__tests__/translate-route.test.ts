import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DEFAULT_TRANSLATE_LANGUAGES } from '../translation';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { GET, POST } from '@/app/api/translate/route';

const ENV_KEYS = [
  'TRANSLATE_PROVIDER',
  'LIBRETRANSLATE_URL',
  'LIBRETRANSLATE_API_KEY',
  'TRANSLATE_API_URL',
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

/**
 * Builds a GET request for the translate route.
 *
 * Args:
 *   headers: Additional request headers.
 *
 * Returns:
 *   The request handed to the route handler.
 */
function get(headers: Record<string, string> = {}) {
  return new NextRequest('https://app.example.test/api/translate', { headers });
}

/**
 * Builds a POST request for the translate route.
 *
 * Args:
 *   body: JSON payload to translate.
 *   headers: Additional request headers.
 *
 * Returns:
 *   The request handed to the route handler.
 */
function post(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest('https://app.example.test/api/translate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('/api/translate provider routing', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 29, resetAt: 0 });
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reports disabled when no provider is configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(get());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: false,
      provider: 'disabled',
      external: false,
      languages: [...DEFAULT_TRANSLATE_LANGUAGES],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports an enabled self-hosted provider with the instance languages', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.TRANSLATE_API_URL = 'http://route-languages.example.test:5000';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        { code: 'ru', name: 'Русский' },
        { code: 'en', name: 'English' },
      ],
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(get());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: true,
      provider: 'libretranslate',
      external: false,
      languages: ['ru', 'en'],
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://route-languages.example.test:5000/languages'
    );
  });

  it('returns an empty language list with no-store when the instance languages request fails', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.LIBRETRANSLATE_URL = 'http://route-languages-fallback.example.test:5000';
    const fetchMock = vi.fn().mockRejectedValue(new Error('unreachable'));
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(get());

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      enabled: true,
      provider: 'libretranslate',
      external: false,
      languages: [],
    });
  });

  it('rejects an unauthenticated status request before reading translation config', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.LIBRETRANSLATE_URL = 'http://route-unauthorized.example.test:5000';
    mocks.getSession.mockResolvedValue(null);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(get({ cookie: 'mail_session=1' }));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('rate limits the status endpoint for a signed-in member', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const request = get();

    const response = await GET(request);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      'account-1:unknown',
      'translate',
      request,
      'unknown'
    );
  });

  it('rejects an unauthenticated translation request before reporting provider status', async () => {
    mocks.getSession.mockResolvedValue(null);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      post({ text: 'привет', targetLang: 'en', provider: 'libretranslate' }, { cookie: 'mail_session=1' })
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('rejects an oversized request body before parsing it', async () => {
    process.env.TRANSLATE_PROVIDER = 'google';
    const response = await POST(
      new NextRequest('https://app.example.test/api/translate', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '999999999' },
        body: JSON.stringify({ text: 'hello', targetLang: 'en', provider: 'google' }),
      })
    );

    expect(response.status).toBe(413);
  });

  it('rejects malformed JSON with a client error', async () => {
    process.env.TRANSLATE_PROVIDER = 'google';
    const response = await POST(
      new NextRequest('https://app.example.test/api/translate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-json',
      })
    );

    expect(response.status).toBe(400);
  });

  it('rejects translation with a disabled status and no outbound request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      post({ text: 'привет', targetLang: 'en', provider: 'libretranslate' })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Translation feature is disabled' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects LibreTranslate when its URL is not configured', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.LIBRETRANSLATE_URL = 'ftp://libretranslate:5000';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      post({ text: 'привет', targetLang: 'en', provider: 'libretranslate' })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Translation provider is not configured' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a request when the displayed provider no longer matches the server', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.LIBRETRANSLATE_URL = 'http://libretranslate:5000';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      post({ text: 'привет', targetLang: 'en', provider: 'google' })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Translation provider changed' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a translation request that omits the displayed provider', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.LIBRETRANSLATE_URL = 'http://libretranslate:5000';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(post({ text: 'привет', targetLang: 'en' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid input', details: expect.any(Array) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('translates through LibreTranslate with an API key and request timeout', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.LIBRETRANSLATE_URL = 'http://libretranslate:5000/';
    process.env.LIBRETRANSLATE_API_KEY = 'secret-key';
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ translatedText: 'hello' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      post({ text: 'привет', targetLang: 'en', sourceLang: 'ru', provider: 'libretranslate' })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ translatedText: 'hello' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://libretranslate:5000/translate');
    expect(options.method).toBe('POST');
    expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(String(options.body))).toEqual({
      q: 'привет',
      source: 'ru',
      target: 'en',
      format: 'text',
      api_key: 'secret-key',
    });
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
  });

  it('omits the API key and lets LibreTranslate detect the source language by default', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.TRANSLATE_API_URL = 'https://translate.example.test/base';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ translatedText: 'привет' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(post({ text: 'hello', targetLang: 'ru', provider: 'libretranslate' }));

    expect(response.status).toBe(200);
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://translate.example.test/base/translate');
    const body = JSON.parse(String(options.body)) as Record<string, string>;
    expect(body).toEqual({ q: 'hello', source: 'auto', target: 'ru', format: 'text' });
    expect(body).not.toHaveProperty('api_key');
  });

  it('returns a generic failure when LibreTranslate responds with an error status', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.LIBRETRANSLATE_URL = 'http://libretranslate:5000';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ translatedText: 'must not be returned' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      post({ text: 'привет', targetLang: 'en', provider: 'libretranslate' })
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Translation failed' });
  });

  it('returns a generic failure when LibreTranslate returns an unexpected body', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.LIBRETRANSLATE_URL = 'http://libretranslate:5000';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ error: 'unsupported language' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      post({ text: 'привет', targetLang: 'en', provider: 'libretranslate' })
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Translation failed' });
  });

  it('returns a generic failure when the LibreTranslate request times out', async () => {
    process.env.TRANSLATE_PROVIDER = 'libretranslate';
    process.env.LIBRETRANSLATE_URL = 'http://libretranslate:5000';
    const fetchMock = vi.fn().mockRejectedValue(new Error('The operation was aborted'));
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      post({ text: 'привет', targetLang: 'en', provider: 'libretranslate' })
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Translation failed' });
  });
});
