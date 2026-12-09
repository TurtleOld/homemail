import { firstHeaderValue, isTrustProxyEnabled, lastHeaderValue } from './proxy-headers';

/**
 * Determine the client IP used for rate limiting and security logs.
 *
 * Without TRUST_PROXY the app cannot tell a real address from a header the
 * client wrote itself, so every request is reported as 'unknown' instead of
 * letting the caller pick its own rate-limit bucket.
 *
 * Args:
 *   request: Incoming request.
 *
 * Returns:
 *   The client address as seen by the nearest trusted proxy, or 'unknown'.
 */
export function getClientIp(request: Request): string {
  if (!isTrustProxyEnabled()) {
    return 'unknown';
  }

  // Traefik and nginx append the peer they handled, so only the last
  // X-Forwarded-For entry is theirs; the earlier ones are client-supplied.
  return (
    lastHeaderValue(request.headers.get('x-forwarded-for')) ||
    firstHeaderValue(request.headers.get('x-real-ip')) ||
    'unknown'
  );
}
