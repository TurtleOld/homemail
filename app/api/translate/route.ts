import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { z } from 'zod';
import { logger } from '@/lib/logger';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import {
  DEFAULT_TRANSLATE_LANGUAGES,
  getLibreTranslateApiKey,
  getLibreTranslateUrl,
  getTranslateProvider,
  getTranslateStatus,
  MAX_TRANSLATE_TEXT_LENGTH,
  type TranslateProvider,
  type TranslateStatusResponse,
} from '@/lib/translation';
import { getLibreTranslateLanguages } from '@/lib/translate-languages';
import { readBodyWithLimit } from '@/lib/request-body';

const TRANSLATE_REQUEST_TIMEOUT_MS = 10_000;
const MAX_TRANSLATE_REQUEST_BYTES = 32 * 1024;

const translateSchema = z.object({
  text: z.string().min(1).max(MAX_TRANSLATE_TEXT_LENGTH),
  targetLang: z.string().length(2),
  sourceLang: z.string().length(2).optional(),
  provider: z.enum(['disabled', 'google', 'libretranslate']),
});

/**
 * Reports whether translation is configured and whether message text leaves
 * the server.
 *
 * Returns:
 *   The current translation feature status for the UI.
 */
export async function GET(request?: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const clientIp = request ? getClientIp(request) : 'unknown';
  const rateLimit = checkRateLimit(
    `${session.accountId}:${clientIp}`,
    'translate',
    request,
    clientIp
  );
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests', resetAt: rateLimit.resetAt },
      { status: 429 }
    );
  }

  const status = getTranslateStatus();
  const languages =
    status.enabled && status.provider === 'libretranslate'
      ? await getLibreTranslateLanguages()
      : [...DEFAULT_TRANSLATE_LANGUAGES];

  const response: TranslateStatusResponse = { ...status, languages };
  const nextResponse = NextResponse.json(response);
  if (status.enabled && status.provider === 'libretranslate' && languages.length === 0) {
    nextResponse.headers.set('Cache-Control', 'no-store');
  }
  return nextResponse;
}

/**
 * Translates message text with the configured provider.
 *
 * Args:
 *   request: Authenticated request carrying text, target language and an
 *     optional source language.
 *
 * Returns:
 *   The translated text, or an error response when translation is disabled,
 *   unauthorized, rate limited, invalid or failing upstream.
 */
export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const clientIp = getClientIp(request);
  const rateLimit = checkRateLimit(
    `${session.accountId}:${clientIp}`,
    'translate',
    request,
    clientIp
  );
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests', resetAt: rateLimit.resetAt },
      { status: 429 }
    );
  }

  try {
    const rawBody = await readBodyWithLimit(request, MAX_TRANSLATE_REQUEST_BYTES);
    if (rawBody === null) {
      return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    const data = translateSchema.parse(body);

    const status = getTranslateStatus();
    if (!status.enabled) {
      const provider = getTranslateProvider();
      const error =
        provider === 'disabled'
          ? 'Translation feature is disabled'
          : 'Translation provider is not configured';
      return NextResponse.json({ error }, { status: 503 });
    }

    if (data.provider !== status.provider) {
      return NextResponse.json({ error: 'Translation provider changed' }, { status: 409 });
    }

    // Do NOT log the text content — it may contain email body PII.
    logger.info('[Translate] Request', {
      provider: status.provider,
      targetLang: data.targetLang,
      sourceLang: data.sourceLang ?? 'auto',
      textLength: data.text.length,
    });

    const translatedText = await translateText(
      status.provider,
      data.text,
      data.targetLang,
      data.sourceLang
    );

    return NextResponse.json({ translatedText });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    logger.error('[Translate] Error', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Translation failed' }, { status: 500 });
  }
}

/**
 * Routes text to the configured translation provider.
 *
 * Args:
 *   provider: Active translation provider.
 *   text: Text to translate.
 *   targetLang: Target language code.
 *   sourceLang: Optional source language code.
 *
 * Returns:
 *   The translated text.
 */
async function translateText(
  provider: TranslateProvider,
  text: string,
  targetLang: string,
  sourceLang?: string
): Promise<string> {
  if (provider === 'google') {
    return translateGoogle(text, targetLang, sourceLang);
  }
  if (provider === 'libretranslate') {
    return translateLibreTranslate(text, targetLang, sourceLang);
  }
  throw new Error(`Unsupported translation provider: ${provider}`);
}

/**
 * Google Translate unofficial endpoint.
 * Text is transmitted to Google's servers.
 */
async function translateGoogle(text: string, targetLang: string, sourceLang?: string): Promise<string> {
  const url = new URL('https://translate.googleapis.com/translate_a/single');
  url.searchParams.set('client', 'gtx');
  url.searchParams.set('sl', sourceLang ?? 'auto');
  url.searchParams.set('tl', targetLang);
  url.searchParams.set('dt', 't');
  url.searchParams.set('q', text);

  const response = await fetch(url.toString(), {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(TRANSLATE_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Translation API returned ${response.status}`);
  }

  const result = await response.json();

  if (Array.isArray(result) && result[0] && Array.isArray(result[0])) {
    return result[0].map((item: unknown[]) => item[0]).join('');
  }

  return text;
}

/**
 * Self-hosted LibreTranslate endpoint.
 *
 * Args:
 *   text: Text to translate.
 *   targetLang: Target language code.
 *   sourceLang: Source language code; auto-detected when omitted.
 *
 * Returns:
 *   The translated text reported by LibreTranslate.
 */
async function translateLibreTranslate(
  text: string,
  targetLang: string,
  sourceLang?: string
): Promise<string> {
  const baseUrl = getLibreTranslateUrl();
  if (!baseUrl) {
    throw new Error('LibreTranslate URL is not configured');
  }

  const body: Record<string, string> = {
    q: text,
    source: sourceLang ?? 'auto',
    target: targetLang,
    format: 'text',
  };
  const apiKey = getLibreTranslateApiKey();
  if (apiKey) {
    body.api_key = apiKey;
  }

  const response = await fetch(`${baseUrl}/translate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TRANSLATE_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Translation API returned ${response.status}`);
  }

  const result = await response.json();
  if (!result || typeof result.translatedText !== 'string') {
    throw new Error('Translation API returned an unexpected response');
  }

  return result.translatedText;
}
