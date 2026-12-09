import { firstHeaderValue, isTrustProxyEnabled } from './proxy-headers';

const ALLOWED_PROTOCOLS = new Set(['http', 'https']);

// hostname[:port] only: no userinfo, path, query, fragment or whitespace, so a
// forwarded host cannot smuggle anything else into the redirect target.
const HOST_PATTERN = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/;

/**
 * Tell whether a forwarded host is a bare hostname with an optional port.
 *
 * Args:
 *   value: Value of a forwarded host header.
 *
 * Returns:
 *   True when the value is `hostname[:port]` with a usable port.
 */
function isForwardedHost(value: string | undefined): value is string {
  if (!value) return false;

  const match = HOST_PATTERN.exec(value);
  if (!match) return false;

  const port = match[2];
  return port === undefined || Number(port) <= 65535;
}

/**
 * Normalize a base-URL candidate, rejecting anything that is not an absolute
 * http(s) URL with a real host.
 *
 * The value usually decides where the browser is redirected next, so a scheme
 * like `javascript:` or an unparsable host has to be dropped rather than
 * passed through.
 *
 * Args:
 *   value: Candidate base URL.
 *
 * Returns:
 *   `scheme://host[:port]` without a path, or null when the value is unusable.
 */
function toBaseUrl(value: string | undefined): string | null {
  if (!value) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;

  return `${url.protocol}//${url.host}`;
}

/**
 * Get the public base URL of the application.
 *
 * Priority:
 * 1. NEXT_PUBLIC_APP_URL environment variable
 * 2. X-Forwarded-Proto + X-Forwarded-Host, only behind a trusted proxy
 * 3. The URL the request arrived on (local development)
 *
 * Args:
 *   request: Incoming request.
 *
 * Returns:
 *   Public base URL without a trailing slash, e.g. "https://mail.example.com".
 */
export function getPublicBaseUrl(request: Request): string {
  const configured = toBaseUrl(process.env.NEXT_PUBLIC_APP_URL);
  if (configured) {
    return configured;
  }

  if (isTrustProxyEnabled()) {
    const proto = firstHeaderValue(request.headers.get('x-forwarded-proto'));
    const host = firstHeaderValue(request.headers.get('x-forwarded-host'));

    // Scheme and host are validated on their own: one header must not be able
    // to smuggle the other into the value an attacker picks.
    if (proto && ALLOWED_PROTOCOLS.has(proto) && isForwardedHost(host)) {
      // The pair still goes through the URL parser: a broken IPv6 literal passes
      // the character check above but would throw on first use.
      const forwarded = toBaseUrl(`${proto}://${host}`);
      if (forwarded) {
        return forwarded;
      }
    }
  }

  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

/**
 * Build a full public URL for a given path.
 *
 * Args:
 *   path: Path to append, e.g. "/login".
 *   request: Incoming request.
 *
 * Returns:
 *   Absolute URL on the public origin, e.g. "https://mail.example.com/login".
 */
export function buildPublicUrl(path: string, request: Request): URL {
  const baseUrl = getPublicBaseUrl(request);
  return new URL(path, baseUrl);
}
