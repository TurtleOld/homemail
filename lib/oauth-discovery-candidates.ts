/**
 * Fallback discovery across the candidate OAuth metadata URLs.
 *
 * Authorization server discovery is shared by authorize, callback, logout and
 * the mobile push proxy so every flow walks the same candidates in order.
 */

import { OAuthDiscovery, type OAuthDiscoveryResponse } from '@/lib/oauth-discovery';

const DEFAULT_TIMEOUT_MS = 10_000;

export interface DiscoveredOAuthEndpoints {
  discoveryUrl: string;
  endpoints: OAuthDiscoveryResponse;
}

export interface DiscoverOAuthEndpointsOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onCandidateError?: (candidate: string, error: unknown) => void;
}

/**
 * Fetches the authorization server metadata from the first working candidate.
 *
 * Args:
 *   discoveryUrls: Candidate URLs in preference order.
 *   options: Timeout, shared abort signal and failure listener.
 *
 * Returns:
 *   The URL that answered and its discovery document.
 *
 * Raises:
 *   Error: No candidate produced a discovery document.
 */
export async function discoverOAuthEndpoints(
  discoveryUrls: readonly string[],
  options: DiscoverOAuthEndpointsOptions = {}
): Promise<DiscoveredOAuthEndpoints> {
  let lastError: unknown;

  for (const candidate of discoveryUrls) {
    try {
      const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const endpoints = await new OAuthDiscovery(candidate).discover(signal);
      return { discoveryUrl: candidate, endpoints };
    } catch (error) {
      lastError = error;
      options.onCandidateError?.(candidate, error);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('OAuth discovery failed');
}
