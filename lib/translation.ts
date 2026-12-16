/** Maximum characters accepted by the translation API in one request. */
export const MAX_TRANSLATE_TEXT_LENGTH = 5000;

export const DEFAULT_TRANSLATE_LANGUAGES = [
  'ru',
  'en',
  'es',
  'fr',
  'de',
  'it',
  'pt',
  'ja',
  'ko',
  'zh',
  'ar',
] as const;

export type TranslateProvider = 'disabled' | 'google' | 'libretranslate';

export interface TranslateStatus {
  enabled: boolean;
  provider: TranslateProvider;
  external: boolean;
}

export interface TranslateStatusResponse extends TranslateStatus {
  languages: string[];
}

/**
 * Resolves the configured translation provider, failing closed to disabled.
 *
 * Args:
 *   env: Environment variables to read.
 *
 * Returns:
 *   A known provider name, or `'disabled'` when the setting is unset or
 *   unrecognized so an email body never leaves the server by accident.
 */
export function getTranslateProvider(env: Record<string, string | undefined> = process.env): TranslateProvider {
  const value = env.TRANSLATE_PROVIDER?.trim().toLowerCase();
  if (value === 'google' || value === 'libretranslate' || value === 'disabled') {
    return value;
  }
  return 'disabled';
}

/**
 * Reads and validates the LibreTranslate base URL.
 *
 * `LIBRETRANSLATE_URL` is the provider-specific setting; Docker Compose
 * deployments set the generic `TRANSLATE_API_URL` instead.
 *
 * Args:
 *   env: Environment variables to read.
 *
 * Returns:
 *   The HTTP(S) base URL without a trailing slash, or null when missing or
 *   invalid.
 */
export function getLibreTranslateUrl(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.LIBRETRANSLATE_URL?.trim() || env.TRANSLATE_API_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.search || url.hash) return null;
    if (raw.includes('?') || raw.includes('#')) return null;
  } catch {
    return null;
  }
  return raw.replace(/\/+$/, '');
}

/**
 * Reads the optional LibreTranslate API key.
 *
 * Args:
 *   env: Environment variables to read.
 *
 * Returns:
 *   The trimmed key, or undefined when an instance needs no authentication.
 */
export function getLibreTranslateApiKey(
  env: Record<string, string | undefined> = process.env
): string | undefined {
  return env.LIBRETRANSLATE_API_KEY?.trim() || undefined;
}

/**
 * Describes whether translation is usable and whether it leaves the server.
 *
 * Args:
 *   env: Environment variables to read.
 *
 * Returns:
 *   Feature status for the API and UI; a provider without its required
 *   configuration is reported as disabled.
 */
export function getTranslateStatus(env: Record<string, string | undefined> = process.env): TranslateStatus {
  const provider = getTranslateProvider(env);
  const enabled =
    provider === 'google' ||
    (provider === 'libretranslate' && getLibreTranslateUrl(env) !== null);

  if (!enabled) {
    return { enabled: false, provider: 'disabled', external: false };
  }

  return { enabled: true, provider, external: provider === 'google' };
}

/**
 * Converts message HTML into readable plain text for translation.
 *
 * Args:
 *   html: Message body HTML.
 *
 * Returns:
 *   Plain text without script/style content or markup.
 */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' ')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits text into chunks that fit the translation API limit.
 *
 * Args:
 *   text: Text to translate.
 *   limit: Maximum characters per chunk.
 *
 * Returns:
 *   Non-empty chunks, each no longer than the limit.
 */
export function splitTextForTranslation(
  text: string,
  limit: number = MAX_TRANSLATE_TEXT_LENGTH
): string[] {
  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length) {
      const slice = text.slice(start, end);
      const breakAt = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf(' '));
      if (breakAt > 0) {
        end = start + breakAt + 1;
      }
    }

    // Never split a surrogate pair, which would corrupt both halves.
    if (
      end < text.length &&
      end - start > 1 &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff &&
      text.charCodeAt(end) >= 0xdc00 &&
      text.charCodeAt(end) <= 0xdfff
    ) {
      end -= 1;
    }

    const chunk = text.slice(start, end).trim();
    if (chunk) {
      chunks.push(chunk);
    }
    start = end;
  }

  return chunks;
}
