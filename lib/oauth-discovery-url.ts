/**
 * Resolution of the OAuth discovery URL and detection of internal hosts.
 *
 * Shared by server-side OAuth flows so they all fetch the same metadata
 * document and agree on which hostnames point inside the deployment network.
 */

/** Metadata path every RFC 8414 authorization server publishes its document at. */
const DISCOVERY_PATH = '/.well-known/oauth-authorization-server';

/**
 * Host from a committed example env file. A value naming it is a placeholder
 * left over from copying `.env.example`, not a server the deployment reaches.
 */
const PLACEHOLDER_DISCOVERY_HOST = 'example.com';

/**
 * Removes trailing slashes from a base URL.
 *
 * Args:
 *   url: URL string that may end with one or more slashes.
 *
 * Returns:
 *   The URL without trailing slashes.
 */
function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Tell whether a discovery URL points at the example env placeholder host.
 *
 * Only the exact `example.com` hostname is a placeholder; real public hosts
 * such as `stalwart.example.com` are kept.
 *
 * Args:
 *   url: Discovery URL as configured.
 *
 * Returns:
 *   True when the hostname is exactly `example.com`.
 */
export function isPlaceholderDiscoveryUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === PLACEHOLDER_DISCOVERY_HOST;
  } catch {
    return false;
  }
}

/**
 * Build the metadata URL of one base address.
 *
 * Args:
 *   base: Base URL of the authorization server, possibly unset.
 *
 * Returns:
 *   The well-known URL, or undefined when there is no base to build it from.
 *     An unset base must never produce `undefined/.well-known/...`: that string
 *     is not a URL, and the request built from it fails somewhere far from the
 *     missing variable that caused it.
 */
function wellKnownUrl(base: string | undefined): string | undefined {
  const trimmed = base?.trim();
  return trimmed ? `${trimTrailingSlashes(trimmed)}${DISCOVERY_PATH}` : undefined;
}

/**
 * Tell whether a URL hostname is an internal container, loopback or IP address.
 *
 * Public FQDNs such as stalwart.example.com contain a service name substring
 * but are reached through the public network, so only single-label hostnames
 * and IP literals count as internal.
 *
 * Args:
 *   hostname: Hostname as reported by the URL parser, IPv6 in brackets.
 *
 * Returns:
 *   True when the hostname points inside the deployment network.
 */
export function isInternalHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (host.includes(':')) return true;
  return !host.includes('.');
}

/**
 * Tell whether server-side requests must use the mail server's container,
 * loopback or address instead of the hostname browsers use.
 *
 * Args:
 *   baseUrl: STALWART_BASE_URL as configured.
 *
 * Returns:
 *   True when the base URL points inside the deployment network.
 */
export function isInternalBaseUrl(baseUrl: string): boolean {
  try {
    return isInternalHostname(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * Resolve the discovery URLs every server-side OAuth flow has to share.
 *
 * Authorize, callback and logout all fetch the same metadata document and then
 * post to the endpoints it names. Resolving the URL per route let them drift:
 * one ignored OAUTH_DISCOVERY_URL, another read a variable that does not exist,
 * and a third built its URL from an unset base. One function keeps them
 * fetching the same document.
 *
 * Args:
 *   env: Environment to read, so that tests and callers can resolve against
 *     something other than the process environment. Read on every call, not at
 *     module load, because the routes are imported before the environment is
 *     finalised in tests and in workers that reload configuration.
 *
 * Returns:
 *   Candidate URLs, most preferred first and de-duplicated. Empty when neither
 *   OAUTH_DISCOVERY_URL nor a base URL is configured.
 */
export function resolveOAuthDiscoveryUrls(
  env: Record<string, string | undefined> = process.env
): string[] {
  const explicit = env.OAUTH_DISCOVERY_URL?.trim();
  const baseUrl = env.STALWART_BASE_URL?.trim();
  const publicWellKnown = wellKnownUrl(env.STALWART_PUBLIC_URL);

  const candidates = [
    explicit && !isPlaceholderDiscoveryUrl(explicit)
      ? trimTrailingSlashes(explicit)
      : undefined,
    // Server-side requests reach the mail server over its internal address when
    // one is configured, and over the public hostname otherwise.
    baseUrl && isInternalBaseUrl(baseUrl) ? wellKnownUrl(baseUrl) : publicWellKnown,
    // Last resort: the public document, so an unreachable internal address
    // still resolves when the deployment publishes metadata publicly.
    publicWellKnown,
  ];

  return Array.from(new Set(candidates.filter((url): url is string => Boolean(url))));
}
