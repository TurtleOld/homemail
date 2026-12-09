import net from 'node:net';
import { SecurityLogger } from './security-logger';
import { isPublicImageAddress } from './protected-image-fetcher';

/**
 * Parses `ALLOWED_DOCKER_NETWORKS` into a checkable set.
 *
 * Entries are addresses or CIDR blocks. Names, empty entries and prefixes the
 * address family cannot carry are dropped instead of being trusted: the value
 * decides which non-public addresses the server may contact.
 *
 * Args:
 *   value: Comma-separated list from the environment.
 *
 * Returns:
 *   A block list holding every valid entry.
 */
function parseAllowedNetworks(value: string | undefined): net.BlockList {
  const blockList = new net.BlockList();

  for (const rawEntry of (value ?? '').split(',')) {
    const entry = rawEntry.trim();
    if (!entry) continue;

    const [address, prefixText, ...rest] = entry.split('/');
    if (rest.length > 0) continue;

    const family = net.isIP(address);
    if (family === 0) continue;

    const maxPrefix = family === 4 ? 32 : 128;
    // `/` with no digits would otherwise parse as a zero-length prefix.
    if (prefixText !== undefined && !/^\d+$/.test(prefixText)) continue;
    const prefix = prefixText === undefined ? maxPrefix : Number(prefixText);
    if (prefix < 0 || prefix > maxPrefix) continue;

    try {
      blockList.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
    } catch {
      // An entry the runtime rejects cannot allow anything.
    }
  }

  return blockList;
}

const ALLOWED_NETWORKS = parseAllowedNetworks(process.env.ALLOWED_DOCKER_NETWORKS);

function isAllowedDockerNetwork(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return false;
  return ALLOWED_NETWORKS.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Tells whether an absolute address must be refused as an SSRF target.
 *
 * Args:
 *   address: Literal IPv4 or IPv6 address.
 *
 * Returns:
 *   True when the address is not publicly routable and not an explicitly
 *   allowed Docker network.
 */
function isBlockedAddress(address: string): boolean {
  return !isPublicImageAddress(address) && !isAllowedDockerNetwork(address);
}

export interface UrlValidationResult {
  valid: boolean;
  reason?: string;
  resolvedIp?: string;
}

/**
 * Validates that a URL may be requested by the server without reaching
 * internal services.
 *
 * Args:
 *   url: URL to validate.
 *   request: Optional request context used for security logging.
 *   allowPrivateIps: Skip the private-address checks.
 *
 * Returns:
 *   The validation result, reporting the first failing check.
 */
export async function validateUrl(
  url: string,
  request?: Request,
  allowPrivateIps: boolean = false
): Promise<UrlValidationResult> {
  const reject = (
    result: UrlValidationResult,
    details: Record<string, unknown> = {}
  ): UrlValidationResult => {
    if (request) {
      SecurityLogger.logSsrfAttempt(request, url, { reason: result.reason, ...details });
    }
    return result;
  };

  try {
    const parsedUrl = new URL(url);

    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      return {
        valid: false,
        reason: 'Only HTTP and HTTPS protocols are allowed',
      };
    }

    // URL keeps an IPv6 literal in brackets, which the address checker cannot parse.
    const hostname = parsedUrl.hostname.replace(/^\[|\]$/g, '');

    if (!allowPrivateIps) {
      if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
        return reject({ valid: false, reason: 'localhost is not allowed' }, { hostname });
      }

      if (net.isIP(hostname) !== 0) {
        if (isBlockedAddress(hostname)) {
          return reject(
            { valid: false, reason: 'Private IP addresses are not allowed' },
            { hostname }
          );
        }
      } else {
        // Resolution is the only way to see where a hostname points, so a
        // failure here must reject rather than fall through to a fetch.
        let addresses: string[];
        try {
          const dns = await import('node:dns/promises');
          addresses = (await dns.lookup(hostname, { all: true, verbatim: true })).map(
            (entry) => entry.address
          );
        } catch (error) {
          return reject(
            { valid: false, reason: 'DNS lookup failed' },
            { hostname, error: error instanceof Error ? error.message : String(error) }
          );
        }

        if (addresses.length === 0) {
          return reject({ valid: false, reason: 'DNS lookup failed' }, { hostname });
        }

        const resolvedIp = addresses.find((address) => isBlockedAddress(address));
        if (resolvedIp) {
          return reject(
            { valid: false, reason: 'DNS resolves to private IP address', resolvedIp },
            { hostname, resolvedIp }
          );
        }
      }
    }

    const allowedDomains = process.env.ALLOWED_EXTERNAL_DOMAINS
      ? process.env.ALLOWED_EXTERNAL_DOMAINS.split(',').map((d) => d.trim())
      : [];

    if (allowedDomains.length > 0) {
      const isAllowed = allowedDomains.some((domain) => {
        if (domain.startsWith('.')) {
          return hostname === domain.slice(1) || hostname.endsWith(domain);
        }
        return hostname === domain;
      });

      if (!isAllowed) {
        return reject({ valid: false, reason: 'Domain is not in whitelist' }, { hostname });
      }
    }

    return {
      valid: true,
    };
  } catch (error) {
    return reject(
      { valid: false, reason: error instanceof Error ? error.message : 'Invalid URL' },
      { error: error instanceof Error ? error.message : String(error) }
    );
  }
}

export function isUrlSafe(url: string): boolean {
  try {
    const parsed = new URL(url);
    const dangerousProtocols = ['javascript:', 'data:', 'vbscript:', 'file:', 'ftp:'];
    return !dangerousProtocols.includes(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Normalizes a link to an absolute HTTPS URL.
 *
 * Args:
 *   value: Candidate link from an email header.
 *
 * Returns:
 *   The absolute `https:` URL, or null for anything a browser could resolve to
 *   a non-HTTPS scheme.
 */
export function normalizeHttpsUrl(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  return parsed.protocol === 'https:' ? parsed.href : null;
}

/**
 * Tells whether a link is an absolute HTTPS URL that a browser can open.
 *
 * Args:
 *   value: Candidate link from an email header.
 *
 * Returns:
 *   True for absolute `https:` URLs only.
 */
export function isHttpsUrl(value: string): boolean {
  return normalizeHttpsUrl(value) !== null;
}
