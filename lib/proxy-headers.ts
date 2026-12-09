/**
 * Helpers for headers set by the reverse proxy in front of the app.
 *
 * Every value here is attacker-controlled: a client can send any forwarding
 * header, and only a proxy that overwrites or appends to it makes it real. A
 * caller therefore has to check isTrustProxyEnabled() before reading one.
 */

/**
 * Tell whether the deployment has a trusted reverse proxy in front.
 *
 * Returns:
 *   True only when TRUST_PROXY is explicitly enabled.
 */
export function isTrustProxyEnabled(): boolean {
  return (process.env.TRUST_PROXY || '').toLowerCase() === 'true';
}

/**
 * First entry of a comma-separated forwarding header.
 *
 * Proxies append to these headers, so the first entry is the one furthest from
 * the app — the client address as the outermost proxy saw it.
 *
 * Args:
 *   header: Raw header value, or null when it was not sent.
 *
 * Returns:
 *   The trimmed first entry, or undefined when the header carries no value.
 */
export function firstHeaderValue(header: string | null): string | undefined {
  return header
    ?.split(',')
    .map((value) => value.trim())
    .find(Boolean);
}

/**
 * Last entry of a comma-separated forwarding header.
 *
 * The peer each proxy handled is appended to the header it received, so the
 * last entry is the only one the nearest proxy vouches for; anything before it
 * came from the client unchanged.
 *
 * Args:
 *   header: Raw header value, or null when it was not sent.
 *
 * Returns:
 *   The trimmed last entry, or undefined when the header carries no value.
 */
export function lastHeaderValue(header: string | null): string | undefined {
  const values = header
    ?.split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return values && values.length > 0 ? values[values.length - 1] : undefined;
}
