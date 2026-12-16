/** Metadata path every RFC 8414 authorization server publishes its document at. */
const DISCOVERY_PATH = '/.well-known/oauth-authorization-server';

/**
 * Host from a committed example env file. A value naming it is a placeholder
 * left over from copying `.env.example`, not a server the deployment reaches.
 */
const PLACEHOLDER_DISCOVERY_HOST = 'example.com';

// Discovery is metadata of the authorization server: it changes rarely, and a
// process that refetched it per request spent a round trip and a worker slot on
// every refresh and revocation.
const DISCOVERY_CACHE_TTL_MS = 3600000;
const OAUTH_DISCOVERY_TIMEOUT_MS = 10_000;

interface CachedDiscovery {
  response: OAuthDiscoveryResponse;
  expiresAt: number;
}

const discoveryCache = new Map<string, CachedDiscovery>();

function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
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
 * Tell whether server-side requests must use the mail server's container,
 * loopback or address instead of the hostname browsers use.
 *
 * Args:
 *   baseUrl: STALWART_BASE_URL as configured.
 */
function isInternalBaseUrl(baseUrl: string): boolean {
  return baseUrl.includes('stalwart') ||
    baseUrl.includes('localhost') ||
    baseUrl.includes('127.0.0.1') ||
    /^http:\/\/\d+\.\d+\.\d+\.\d+/.test(baseUrl);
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
    explicit && !explicit.includes(PLACEHOLDER_DISCOVERY_HOST)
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

export interface OAuthDiscoveryResponse {
  issuer: string;
  device_authorization_endpoint?: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  authorization_endpoint?: string;
  introspection_endpoint?: string;
  grant_types_supported?: string[];
  scopes_supported?: string[];
  response_types_supported?: string[];
}

export class OAuthDiscovery {
  private readonly discoveryUrl: string;

  constructor(discoveryUrl: string) {
    this.discoveryUrl = discoveryUrl.replace(/\/$/, '');
  }

  /**
   * Fetch and cache the authorization server metadata.
   *
   * Args:
   *   signal: Cancels the request; callers that spend a shared deadline on the
   *     request they make next pass the same signal through.
   *
   * Returns:
   *   The discovery document.
   */
  async discover(signal?: AbortSignal): Promise<OAuthDiscoveryResponse> {
    const now = Date.now();

    const cached = discoveryCache.get(this.discoveryUrl);
    if (cached && cached.expiresAt > now) {
      return cached.response;
    }

    try {
      const { logger } = await import('@/lib/logger');
      logger.info(`[OAuthDiscovery] Attempting discovery at: ${this.discoveryUrl}`);
      
      const response = await fetch(this.discoveryUrl, {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
        },
        signal: signal ?? AbortSignal.timeout(OAUTH_DISCOVERY_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        logger.error(`[OAuthDiscovery] Discovery failed: ${response.status} ${response.statusText}, URL: ${this.discoveryUrl}, Response: ${errorText.substring(0, 200)}`);
        throw new Error(`Discovery failed: ${response.status} ${response.statusText}`);
      }

      let data = await response.json() as Partial<OAuthDiscoveryResponse>;

      if (!data.token_endpoint) {
        logger.error('[OAuthDiscovery] Discovery response missing token_endpoint', {
          url: this.discoveryUrl,
          keys: Object.keys(data),
        });
        throw new Error('Missing token_endpoint in discovery response');
      }
      if (!data.issuer) {
        const issuerFallback = process.env.STALWART_PUBLIC_URL || new URL(this.discoveryUrl).origin;
        logger.warn('[OAuthDiscovery] Discovery response missing issuer; using configured URL as issuer fallback', {
          url: this.discoveryUrl,
          issuerFallback,
          keys: Object.keys(data),
        });
        data.issuer = issuerFallback;
      }

      const publicUrl = process.env.STALWART_PUBLIC_URL;
      const endpointBaseUrl = publicUrl || data.issuer || new URL(this.discoveryUrl).origin;
      if (endpointBaseUrl) {
        const normalizeUrl = (url: string | undefined): string | undefined => {
          if (!url) return url;
          try {
            const urlObj = new URL(url, endpointBaseUrl);
            const isInternal = !urlObj.hostname.includes('.') ||
                              urlObj.hostname.includes('stalwart') || 
                              urlObj.hostname === 'localhost' || 
                              urlObj.hostname === '127.0.0.1' ||
                              /^\d+\.\d+\.\d+\.\d+$/.test(urlObj.hostname);
            
            if (isInternal) {
              const publicUrlObj = new URL(endpointBaseUrl);
              urlObj.hostname = publicUrlObj.hostname;
              urlObj.protocol = publicUrlObj.protocol;
              if (publicUrlObj.port && publicUrlObj.port !== '80' && publicUrlObj.port !== '443') {
                urlObj.port = publicUrlObj.port;
              } else if (urlObj.protocol === 'https:') {
                urlObj.port = '';
              }
              const normalized = urlObj.toString();
              logger.info(`[OAuthDiscovery] Normalized internal URL to public: ${url} -> ${normalized}`);
              return normalized;
            }

            if (url !== urlObj.toString()) {
              const normalized = urlObj.toString();
              logger.info(`[OAuthDiscovery] Resolved relative URL: ${url} -> ${normalized}`);
              return normalized;
            }
          } catch {
          }
          return url;
        };

        const normalizeIssuer = (issuer: string | undefined): string | undefined => {
          if (!issuer) return issuer;
          try {
            const issuerUrl = new URL(issuer);
            const isInternal = !issuerUrl.hostname.includes('.') ||
                              issuerUrl.hostname.includes('stalwart') ||
                              issuerUrl.hostname === 'localhost' ||
                              issuerUrl.hostname === '127.0.0.1' ||
                              /^\d+\.\d+\.\d+\.\d+$/.test(issuerUrl.hostname);

            return isInternal ? normalizeUrl(issuer) : issuer;
          } catch {
            return normalizeUrl(issuer) || issuer;
          }
        };

        data = {
          ...data,
          issuer: normalizeIssuer(data.issuer),
          device_authorization_endpoint: normalizeUrl(data.device_authorization_endpoint) || data.device_authorization_endpoint,
          token_endpoint: normalizeUrl(data.token_endpoint) || data.token_endpoint,
          authorization_endpoint: normalizeUrl(data.authorization_endpoint),
          introspection_endpoint: normalizeUrl(data.introspection_endpoint),
          revocation_endpoint: normalizeUrl(data.revocation_endpoint),
        };
      }

      const discovered = data as OAuthDiscoveryResponse;

      logger.info(`[OAuthDiscovery] Discovery successful, issuer: ${discovered.issuer}, device_endpoint: ${discovered.device_authorization_endpoint || 'not advertised'}`);

      discoveryCache.set(this.discoveryUrl, {
        response: discovered,
        expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
      });

      return discovered;
    } catch (error) {
      const { logger } = await import('@/lib/logger');
      if (error instanceof TypeError && error.message.includes('fetch failed')) {
        const cause = (error as any).cause;
        logger.error(`[OAuthDiscovery] Network error during discovery, URL: ${this.discoveryUrl}`, {
          message: error.message,
          cause: cause ? {
            code: cause.code,
            errno: cause.errno,
            syscall: cause.syscall,
            address: cause.address,
            port: cause.port,
          } : undefined,
        });
        throw new Error(`Network error during OAuth discovery: ${error.message}. URL: ${this.discoveryUrl}. Check that STALWART_PUBLIC_URL is set correctly and the discovery endpoint is accessible.`);
      }
      logger.error(`[OAuthDiscovery] Discovery error, URL: ${this.discoveryUrl}`, error);
      throw error;
    }
  }

  clearCache(): void {
    discoveryCache.delete(this.discoveryUrl);
  }
}
