import { getLibreTranslateUrl } from './translation';

const LANGUAGES_CACHE_TTL_MS = 5 * 60 * 1000;
const LANGUAGES_REQUEST_TIMEOUT_MS = 5_000;

interface LanguagesCacheEntry {
  languages: string[];
  expiresAt: number;
}

const languagesCache = new Map<string, LanguagesCacheEntry>();

/**
 * Extracts language codes from a LibreTranslate `/languages` response.
 *
 * Args:
 *   payload: Parsed JSON response from the instance.
 *
 * Returns:
 *   Language codes in the order the instance reported them.
 */
function parseLanguages(payload: unknown): string[] {
  if (!Array.isArray(payload)) return [];
  const codes: string[] = [];
  for (const item of payload) {
    if (!item || typeof item !== 'object') continue;
    const code = (item as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) {
      codes.push(code.trim());
    }
  }
  return codes;
}

/**
 * Loads the languages loaded on the configured LibreTranslate instance.
 *
 * Results are cached per base URL for five minutes. A failed refresh returns
 * the last successful list for that URL, or an empty list when the instance
 * has never answered, without caching the failure so the next request retries.
 *
 * Args:
 *   env: Environment variables to read.
 *
 * Returns:
 *   Available language codes, or an empty list when the instance is unavailable.
 */
export async function getLibreTranslateLanguages(
  env: Record<string, string | undefined> = process.env
): Promise<string[]> {
  const baseUrl = getLibreTranslateUrl(env);
  if (!baseUrl) {
    return [];
  }

  const now = Date.now();
  const cached = languagesCache.get(baseUrl);
  if (cached && cached.expiresAt > now) {
    return [...cached.languages];
  }

  try {
    const response = await fetch(`${baseUrl}/languages`, {
      signal: AbortSignal.timeout(LANGUAGES_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Languages API returned ${response.status}`);
    }

    const languages = parseLanguages(await response.json());
    if (languages.length === 0) {
      throw new Error('Languages API returned no languages');
    }

    languagesCache.set(baseUrl, {
      languages,
      expiresAt: now + LANGUAGES_CACHE_TTL_MS,
    });
    return [...languages];
  } catch {
    return cached ? [...cached.languages] : [];
  }
}
