import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TRANSLATE_LANGUAGES } from '../translation';
import { getLibreTranslateLanguages } from '../translate-languages';

describe('getLibreTranslateLanguages', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('loads the instance languages and caches them for five minutes', async () => {
    const env = {
      TRANSLATE_PROVIDER: 'libretranslate',
      LIBRETRANSLATE_URL: 'http://languages-cache.example.test:5000',
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        { code: 'en', name: 'English', targets: ['en', 'ru'] },
        { code: 'ru', name: 'Русский', targets: ['en', 'ru'] },
        { code: 42, name: 'Broken entry' },
      ],
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(getLibreTranslateLanguages(env)).resolves.toEqual(['en', 'ru']);
    await expect(getLibreTranslateLanguages(env)).resolves.toEqual(['en', 'ru']);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://languages-cache.example.test:5000/languages'
    );
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(options.signal).toBeInstanceOf(AbortSignal);

    vi.setSystemTime(new Date('2026-01-01T00:05:01Z'));
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => [{ code: 'ru', name: 'Русский' }],
    });

    await expect(getLibreTranslateLanguages(env)).resolves.toEqual(['ru']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns an empty list on failure without caching it when nothing succeeded yet', async () => {
    const env = {
      TRANSLATE_PROVIDER: 'libretranslate',
      LIBRETRANSLATE_URL: 'http://languages-fallback.example.test:5000',
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({}),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [{ code: 'en', name: 'English' }],
      });
    vi.stubGlobal('fetch', fetchMock);

    await expect(getLibreTranslateLanguages(env)).resolves.toEqual([]);
    await expect(getLibreTranslateLanguages(env)).resolves.toEqual(['en']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reuses the last successful cached list when a later refresh fails', async () => {
    const env = {
      TRANSLATE_PROVIDER: 'libretranslate',
      LIBRETRANSLATE_URL: 'http://languages-stale.example.test:5000',
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [
          { code: 'ru', name: 'Русский' },
          { code: 'en', name: 'English' },
        ],
      })
      .mockRejectedValueOnce(new Error('unreachable'))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [{ code: 'ru', name: 'Русский' }],
      });
    vi.stubGlobal('fetch', fetchMock);

    await expect(getLibreTranslateLanguages(env)).resolves.toEqual(['ru', 'en']);
    vi.setSystemTime(new Date('2026-01-01T00:05:01Z'));
    await expect(getLibreTranslateLanguages(env)).resolves.toEqual(['ru', 'en']);
    await expect(getLibreTranslateLanguages(env)).resolves.toEqual(['ru']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('returns an empty list when the configured URL is missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      getLibreTranslateLanguages({ TRANSLATE_PROVIDER: 'libretranslate' })
    ).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
