import { logger } from './logger';
import { getPublicBaseUrl } from './public-url';

const CSRF_COOKIE_NAME = 'csrf_token';
const CSRF_HEADER_NAME = 'x-csrf-token';

/**
 * Read a cookie directly from the request header.
 *
 * Middleware runs on the Edge runtime, where `cookies()` from `next/headers`
 * is unavailable, so CSRF validation must not depend on it.
 */
function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie');
  if (!header) return undefined;

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const cookieName = part.slice(0, separator).trim();
    if (cookieName !== name) continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  return undefined;
}

function constantTimeEqual(a: string, b: string): boolean {
  const length = Math.max(a.length, b.length);
  let mismatch = a.length ^ b.length;
  for (let i = 0; i < length; i += 1) {
    mismatch |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return mismatch === 0;
}

/**
 * Origin of an absolute URL.
 *
 * Args:
 *   value: URL to read the origin from.
 *
 * Returns:
 *   Its scheme, host and port, or null when the value does not parse.
 */
function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * Origins this deployment accepts as its own.
 *
 * The public base URL already accounts for TRUST_PROXY and rejects a broken
 * host, so comparing whole origins keeps a lookalike scheme or port out without
 * trusting a header the client can set.
 *
 * Args:
 *   request: Request being validated.
 *
 * Returns:
 *   The public origin of this deployment plus every configured extra origin.
 */
function allowedOrigins(request: Request): Set<string> {
  const allowed = new Set<string>();

  const publicOrigin = originOf(getPublicBaseUrl(request));
  if (publicOrigin) {
    allowed.add(publicOrigin);
  }

  // Extra hosts are configured without a scheme, so both have to be accepted.
  const extraHosts = (process.env.ALLOWED_ORIGIN_HOSTS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  for (const host of extraHosts) {
    const origins = host.includes('://')
      ? [originOf(host)]
      : [originOf(`https://${host}`), originOf(`http://${host}`)];
    for (const origin of origins) {
      if (origin) {
        allowed.add(origin);
      }
    }
  }

  return allowed;
}

/**
 * Validate that a request comes from this application.
 *
 * Args:
 *   request: Request to validate.
 *
 * Returns:
 *   True when the request carries no origin/referer of a foreign site.
 */
export function validateOrigin(request: Request): boolean {
  if (process.env.NODE_ENV === 'development') {
    return true;
  }

  // Fast-path: Sec-Fetch-Site is a browser-enforced fetch metadata header.
  // If present and value is 'cross-site', reject immediately — no need to
  // inspect Origin/Referer (those can be missing or spoofed by curl/scripts,
  // but real browsers always set Sec-Fetch-Site).
  const secFetchSite = request.headers.get('sec-fetch-site');
  if (secFetchSite === 'cross-site') {
    return false;
  }
  // 'same-origin' and 'same-site' are safe; 'none' is navigation (also safe
  // for our purposes). Absent header means old browser → fall through to
  // Origin/Referer check below.

  const origin = request.headers.get('origin');
  const referer = request.headers.get('referer');

  if (!origin && !referer) {
    return false;
  }

  const allowed = allowedOrigins(request);

  const isAllowedUrl = (value: string) => {
    const candidate = originOf(value);
    return candidate !== null && allowed.has(candidate);
  };

  if (origin && !isAllowedUrl(origin)) {
    return false;
  }

  if (referer && !isAllowedUrl(referer)) {
    return false;
  }

  return true;
}

/**
 * Validate the double-submit CSRF token and request origin.
 *
 * Safe methods pass so the same check can guard every API route from
 * middleware. This module must stay Edge-compatible: it only uses Web APIs.
 */
export async function validateCsrf(request: Request): Promise<boolean> {
  const method = request.method.toUpperCase();

  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  if (process.env.NODE_ENV === 'development' && process.env.DISABLE_CSRF === 'true') {
    return true;
  }

  if (!validateOrigin(request)) {
    logger.warn('[csrf] origin validation failed', { method });
    return false;
  }

  const cookieToken = readCookie(request, CSRF_COOKIE_NAME);
  const headerToken = request.headers.get(CSRF_HEADER_NAME);

  if (!cookieToken || !headerToken || !constantTimeEqual(cookieToken, headerToken)) {
    logger.warn('[csrf] token validation failed', { method });
    return false;
  }

  return true;
}
