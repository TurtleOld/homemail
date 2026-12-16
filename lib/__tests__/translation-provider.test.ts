import { describe, expect, it } from 'vitest';
import {
  getLibreTranslateUrl,
  getTranslateProvider,
  getTranslateStatus,
} from '../translation';

describe('getTranslateProvider', () => {
  it('stays disabled when the provider is not configured', () => {
    expect(getTranslateProvider({})).toBe('disabled');
    expect(getTranslateProvider({ TRANSLATE_PROVIDER: '' })).toBe('disabled');
  });

  it('recognizes a configured provider regardless of case and padding', () => {
    expect(getTranslateProvider({ TRANSLATE_PROVIDER: '  LibREtranslaTE ' })).toBe(
      'libretranslate'
    );
    expect(getTranslateProvider({ TRANSLATE_PROVIDER: 'GOOGLE' })).toBe('google');
    expect(getTranslateProvider({ TRANSLATE_PROVIDER: 'disabled' })).toBe('disabled');
  });

  it('fails closed for an unknown provider name', () => {
    expect(getTranslateProvider({ TRANSLATE_PROVIDER: 'deepl' })).toBe('disabled');
  });
});

describe('getLibreTranslateUrl', () => {
  it('accepts HTTP and HTTPS URLs and trims trailing slashes', () => {
    expect(getLibreTranslateUrl({ LIBRETRANSLATE_URL: 'http://libretranslate:5000' })).toBe(
      'http://libretranslate:5000'
    );
    expect(
      getLibreTranslateUrl({ LIBRETRANSLATE_URL: 'https://translate.example.test/prefix/' })
    ).toBe('https://translate.example.test/prefix');
  });

  it('falls back to TRANSLATE_API_URL and prefers the provider-specific variable', () => {
    expect(getLibreTranslateUrl({ TRANSLATE_API_URL: 'http://libretranslate:5000/' })).toBe(
      'http://libretranslate:5000'
    );
    expect(
      getLibreTranslateUrl({
        TRANSLATE_API_URL: 'http://from-compose:5000',
        LIBRETRANSLATE_URL: 'https://override.example.test',
      })
    ).toBe('https://override.example.test');
  });

  it('rejects missing, malformed and non-HTTP URLs', () => {
    expect(getLibreTranslateUrl({})).toBeNull();
    expect(getLibreTranslateUrl({ LIBRETRANSLATE_URL: '   ' })).toBeNull();
    expect(getLibreTranslateUrl({ LIBRETRANSLATE_URL: 'not a url' })).toBeNull();
    expect(getLibreTranslateUrl({ LIBRETRANSLATE_URL: 'ftp://libretranslate:5000' })).toBeNull();
    expect(getLibreTranslateUrl({ LIBRETRANSLATE_URL: 'javascript:alert(1)' })).toBeNull();
  });

  it('rejects base URLs carrying a query or fragment', () => {
    expect(
      getLibreTranslateUrl({ LIBRETRANSLATE_URL: 'http://libretranslate:5000/?api_key=secret' })
    ).toBeNull();
    expect(
      getLibreTranslateUrl({ LIBRETRANSLATE_URL: 'http://libretranslate:5000/#section' })
    ).toBeNull();
    expect(
      getLibreTranslateUrl({ TRANSLATE_API_URL: 'https://translate.example.test?model=en' })
    ).toBeNull();
    expect(getLibreTranslateUrl({ LIBRETRANSLATE_URL: 'http://libretranslate:5000/?' })).toBeNull();
    expect(getLibreTranslateUrl({ LIBRETRANSLATE_URL: 'http://libretranslate:5000/#' })).toBeNull();
  });
});

describe('getTranslateStatus', () => {
  it('reports the feature as disabled when nothing is configured', () => {
    expect(getTranslateStatus({})).toEqual({
      enabled: false,
      provider: 'disabled',
      external: false,
    });
  });

  it('treats Google as an enabled external provider', () => {
    expect(getTranslateStatus({ TRANSLATE_PROVIDER: 'google' })).toEqual({
      enabled: true,
      provider: 'google',
      external: true,
    });
  });

  it('enables LibreTranslate only with a valid URL', () => {
    expect(
      getTranslateStatus({
        TRANSLATE_PROVIDER: 'libretranslate',
        LIBRETRANSLATE_URL: 'http://libretranslate:5000',
      })
    ).toEqual({
      enabled: true,
      provider: 'libretranslate',
      external: false,
    });

    expect(getTranslateStatus({ TRANSLATE_PROVIDER: 'libretranslate' })).toEqual({
      enabled: false,
      provider: 'disabled',
      external: false,
    });

    expect(
      getTranslateStatus({
        TRANSLATE_PROVIDER: 'libretranslate',
        LIBRETRANSLATE_URL: 'ftp://libretranslate:5000',
      })
    ).toEqual({
      enabled: false,
      provider: 'disabled',
      external: false,
    });
  });
});
