import type { OAuthDiscoveryResponse } from './oauth-discovery';
import { discoverOAuthEndpoints } from './oauth-discovery-candidates';
import { fetchOAuthEndpoint } from './oauth-http';
import { OAuthTokenStore, withAccountTokenLock, type StoredToken } from './oauth-token-store';
import { JMAPClient } from '../providers/stalwart-jmap/jmap-client';
import { logger } from './logger';
import { OAuthReauthorizationRequiredError, isCredentialRejection } from './oauth-errors';

interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

// Refresh tokens rotate on redemption (RFC 6749 §6); since a new
// OAuthJMAPClient is created per call, this dedupes concurrent refreshes
// per account so two pollers never redeem the same token twice.
const refreshInFlight = new Map<string, Promise<void>>();

// Suppresses repeat token-endpoint calls for an account whose refresh
// token is confirmed dead, instead of retrying every poll tick forever.
const REFRESH_FAILURE_COOLDOWN_MS = 60_000;
const refreshFailureCache = new Map<string, { error: Error; expiresAt: number }>();

// Only invalid_grant/invalid_token/invalid_client/unauthorized_client (RFC 6749
// §5.2, RFC 6750 §3.1) are terminal; network errors and 5xx should retry on the
// next tick instead.
function isPermanentGrantFailure(error: Error): boolean {
  return /invalid_grant|invalid_token|invalid_client|unauthorized_client/i.test(error.message);
}

/**
 * Forget the recorded refresh failure of an account.
 *
 * The cooldown outlives the grant it was recorded for: once the user signs in
 * again the stored refresh token is valid, but every poll handled by this
 * worker would keep throwing the cached error until the cooldown ran out.
 * Sign-in calls this when it stores the new token. Only this worker's map is
 * cleared, since each Next.js worker keeps its own.
 *
 * Args:
 *   accountId: Account whose recorded failure is dropped.
 */
export function clearRefreshFailureCache(accountId: string): void {
  refreshFailureCache.delete(accountId);
}

// Requests to the authorization server run inside withAccountTokenLock, whose
// own timeout is 5s: a hung endpoint must give up first so the lock is released
// normally instead of being reported as a lock timeout.
const OAUTH_REQUEST_TIMEOUT_MS = 4_000;

/**
 * Tell whether two stored records describe the same token.
 *
 * Args:
 *   left: First stored record.
 *   right: Second stored record.
 */
function isSameToken(left: StoredToken, right: StoredToken): boolean {
  return left.accessToken === right.accessToken && left.refreshToken === right.refreshToken;
}

export interface OAuthJMAPConfig {
  discoveryUrl: string;
  discoveryUrls?: string[];
  clientId: string;
  baseUrl: string;
  accountId: string;
}

export class OAuthJMAPClient {
  private readonly discoveryUrls: string[];
  private readonly tokenStore: OAuthTokenStore;
  private readonly config: OAuthJMAPConfig;
  private jmapClient: JMAPClient | null = null;

  constructor(config: OAuthJMAPConfig) {
    this.config = config;
    this.discoveryUrls = config.discoveryUrls?.length
      ? config.discoveryUrls
      : [config.discoveryUrl];
    this.tokenStore = new OAuthTokenStore();
  }

  /**
   * Fetches the authorization server metadata from the first working candidate.
   *
   * Args:
   *   signal: Deadline shared with the request that depends on discovery.
   *
   * Returns:
   *   The discovered authorization server endpoints.
   */
  private async discover(signal: AbortSignal): Promise<OAuthDiscoveryResponse> {
    const { endpoints } = await discoverOAuthEndpoints(this.discoveryUrls, { signal });
    return endpoints;
  }

  async getJMAPClient(forceRefresh: boolean = false): Promise<JMAPClient> {
    if (this.jmapClient && !forceRefresh) {
      return this.jmapClient;
    }

    const token = await this.tokenStore.getToken(this.config.accountId);

    if (!token) {
      throw new OAuthReauthorizationRequiredError('No OAuth token stored for this account');
    }

    if (token.expiresAt && token.expiresAt <= Date.now()) {
      if (token.refreshToken) {
        try {
          await this.refreshToken();
          const refreshedToken = await this.tokenStore.getToken(this.config.accountId);
          if (!refreshedToken) {
            throw new OAuthReauthorizationRequiredError('Token refresh left no stored token');
          }
          this.jmapClient = new JMAPClient(
            this.config.baseUrl,
            refreshedToken.accessToken,
            this.config.accountId
          );
          return this.jmapClient;
        } catch (error) {
          if (error instanceof OAuthReauthorizationRequiredError) {
            throw error;
          }
          if (error instanceof Error && isPermanentGrantFailure(error)) {
            throw new OAuthReauthorizationRequiredError('Refresh token rejected by the authorization server');
          }
          throw error;
        }
      } else {
        throw new OAuthReauthorizationRequiredError('Token expired and no refresh token is stored');
      }
    }

    this.jmapClient = new JMAPClient(
      this.config.baseUrl,
      token.accessToken,
      this.config.accountId
    );

    return this.jmapClient;
  }

  /**
   * Run one JMAP request, refreshing the token once if the server rejects it.
   *
   * Args:
   *   requestFn: Callback that performs the request with the built client.
   *
   * Returns:
   *   Whatever `requestFn` returns.
   *
   * Raises:
   *   OAuthReauthorizationRequiredError: The token is gone, the refresh was
   *     refused for good, or the server still rejects the refreshed token.
   *   Error: Any other failure, left as it came so a transient one can retry.
   */
  async handleJMAPRequest<T>(
    requestFn: (client: JMAPClient) => Promise<T>
  ): Promise<T> {
    let client = await this.getJMAPClient();

    try {
      return await requestFn(client);
    } catch (error) {
      if (!isCredentialRejection(error)) {
        throw error;
      }

      const token = await this.tokenStore.getToken(this.config.accountId);

      if (!token?.refreshToken) {
        throw new OAuthReauthorizationRequiredError('Stored token was rejected and no refresh token exists');
      }

      try {
        await this.refreshToken();
      } catch (refreshError) {
        if (refreshError instanceof OAuthReauthorizationRequiredError) {
          throw refreshError;
        }
        if (refreshError instanceof Error && isPermanentGrantFailure(refreshError)) {
          throw new OAuthReauthorizationRequiredError('Refresh token rejected by the authorization server');
        }
        throw refreshError;
      }

      client = await this.getJMAPClient(true);

      try {
        return await requestFn(client);
      } catch (retryError) {
        if (isCredentialRejection(retryError)) {
          throw new OAuthReauthorizationRequiredError('Refreshed token was rejected by the server');
        }
        throw retryError;
      }
    }
  }

  async refreshToken(): Promise<void> {
    const key = this.config.accountId;

    const cachedFailure = refreshFailureCache.get(key);
    if (cachedFailure && cachedFailure.expiresAt > Date.now()) {
      throw cachedFailure.error;
    }

    const inFlight = refreshInFlight.get(key);
    if (inFlight) {
      return inFlight;
    }

    const attempt = this.performTokenRefresh()
      .then(() => {
        refreshFailureCache.delete(key);
      })
      .catch((error: unknown) => {
        const err = error instanceof Error ? error : new Error(String(error));
        if (isPermanentGrantFailure(err)) {
          refreshFailureCache.set(key, { error: err, expiresAt: Date.now() + REFRESH_FAILURE_COOLDOWN_MS });
        }
        throw err;
      })
      .finally(() => {
        if (refreshInFlight.get(key) === attempt) {
          refreshInFlight.delete(key);
        }
      });
    refreshInFlight.set(key, attempt);
    return attempt;
  }

  private async performTokenRefresh(): Promise<void> {
    const observed = await this.tokenStore.getToken(this.config.accountId);

    if (!observed?.refreshToken) {
      throw new Error('No refresh token available');
    }

    // Refresh tokens rotate on redemption, so the request has to be exclusive
    // across processes as well: redeeming the same token twice fails and can
    // invalidate the session. The same lock serializes logout for the account.
    await withAccountTokenLock(this.config.accountId, async (lease) => {
      await lease?.assertHeld();
      const token = await this.tokenStore.getToken(this.config.accountId);

      if (!token) {
        throw new Error('Sign-in ended while the OAuth token was being refreshed');
      }

      if (!isSameToken(token, observed)) {
        // Another process refreshed the token while this one waited for the
        // lock; its result is newer than anything this call could fetch.
        this.jmapClient = null;
        return;
      }

      const refreshToken = token.refreshToken;
      if (!refreshToken) {
        throw new Error('No refresh token available');
      }

      // One deadline covers discovery and the token request, so a slow
      // discovery cannot stretch the request past the lock's own timeout.
      await lease?.assertHeld();
      const signal = AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS);
      const discovery = await this.discover(signal);

      const body = new URLSearchParams();
      body.append('grant_type', 'refresh_token');
      body.append('refresh_token', refreshToken);
      body.append('client_id', this.config.clientId);

      await lease?.assertHeld();
      const response = await fetchOAuthEndpoint(discovery.token_endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
        },
        body: body.toString(),
        signal,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(`Token refresh failed: ${response.status} ${response.statusText} - ${errorText}`);
      }

      const newToken = await response.json() as TokenResponse;

      const expiresAt = newToken.expires_in
        ? Date.now() + (newToken.expires_in * 1000)
        : undefined;

      // The refresh rotated the token that `token` holds, so the write is only
      // valid while that record is still the stored one: a logout or a refresh
      // from another process must win over this response.
      await lease?.assertHeld();
      const savedToken = await this.tokenStore.saveRefreshedToken(this.config.accountId, token, {
        accessToken: newToken.access_token,
        tokenType: newToken.token_type,
        expiresAt,
        refreshToken: newToken.refresh_token ?? refreshToken,
        scopes: newToken.scope?.split(' ') ?? token.scopes,
      });

      if (!savedToken) {
        throw new Error('Sign-in ended while the OAuth token was being refreshed');
      }

      this.jmapClient = null;
    });
  }

  /**
   * Revoke a token at the authorization server.
   *
   * Args:
   *   tokenOverride: Record the caller already selected. Re-reading here could
   *     revoke the token a fresh sign-in stored while the caller was working.
   */
  async revokeToken(tokenOverride?: StoredToken): Promise<void> {
    const token = tokenOverride ?? (await this.tokenStore.getToken(this.config.accountId));
    if (!token) return;

    try {
      // One deadline covers discovery and every revocation request, so the
      // calls together stay inside the account lock's own timeout.
      const signal = AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS);
      const discovery = await this.discover(signal);
      // Only revoke where the server says it can: posting the token to a guessed
      // path would send it to an endpoint that does not exist (Stalwart 0.15/0.16
      // advertises no revocation endpoint at all).
      const revocationUrl = discovery.revocation_endpoint;
      if (!revocationUrl) {
        logger.info('[OAuth] Server advertises no revocation endpoint, skipping token revocation');
        return;
      }

      // RFC 7009 revokes one token per request, and revoking the access token
      // leaves the refresh token — and so the mailbox — usable at the server.
      const revocations: Array<[string, string]> = [[token.accessToken, 'access_token']];
      if (token.refreshToken) {
        revocations.push([token.refreshToken, 'refresh_token']);
      }

      // Each revocation stands on its own: a network error or a 4xx on one must
      // not skip the other, so both are awaited to completion.
      await Promise.allSettled(
        revocations.map(([value, hint]) => this.revokeSingleToken(revocationUrl, value, hint, signal))
      );
    } catch {
      // Best-effort: log but don't block logout
    }
  }

  /**
   * Send one token to the revocation endpoint and report a failed attempt.
   *
   * Args:
   *   revocationUrl: RFC 7009 endpoint of the authorization server.
   *   token: Token value to revoke.
   *   hint: RFC 7009 token_type_hint for that value.
   *   signal: Deadline shared with the caller.
   */
  private async revokeSingleToken(
    revocationUrl: string,
    token: string,
    hint: string,
    signal: AbortSignal
  ): Promise<void> {
    try {
      const body = new URLSearchParams();
      body.append('token', token);
      body.append('token_type_hint', hint);
      body.append('client_id', this.config.clientId);

      const response = await fetchOAuthEndpoint(revocationUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
        },
        body: body.toString(),
        signal,
      });

      if (!response.ok) {
        // The token stays valid at the server, which is worth knowing.
        logger.warn('[OAuth] Token revocation rejected', { hint, status: response.status });
      }
    } catch (error) {
      logger.warn('[OAuth] Token revocation failed', {
        hint,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async logout(): Promise<void> {
    await this.tokenStore.deleteToken(this.config.accountId);
    this.jmapClient = null;
  }

  async hasValidToken(): Promise<boolean> {
    return await this.tokenStore.hasValidToken(this.config.accountId);
  }
}
