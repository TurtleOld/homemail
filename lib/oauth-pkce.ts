/**
 * OAuth 2.1 PKCE (Proof Key for Code Exchange) implementation
 * RFC 7636: https://datatracker.ietf.org/doc/html/rfc7636
 */

import crypto from 'node:crypto';

/**
 * Generate a cryptographically random code verifier
 * Must be 43-128 characters, base64url-encoded
 */
export function generateCodeVerifier(): string {
  // Generate 32 random bytes (will be 43 chars in base64url)
  const randomBytes = crypto.randomBytes(32);
  return base64UrlEncode(randomBytes);
}

/**
 * Generate code challenge from verifier using SHA256
 * code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))
 */
export function generateCodeChallenge(verifier: string): string {
  const hash = crypto.createHash('sha256').update(verifier).digest();
  return base64UrlEncode(hash);
}

/**
 * Base64URL encoding (without padding)
 * RFC 4648 Section 5: https://datatracker.ietf.org/doc/html/rfc4648#section-5
 */
function base64UrlEncode(buffer: Buffer): string {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

/**
 * Generate random state parameter for CSRF protection
 */
export function generateState(): string {
  // 16 bytes = 128 bits of entropy
  const randomBytes = crypto.randomBytes(16);
  return base64UrlEncode(randomBytes);
}

/**
 * Scopes HomeMail requests from Stalwart.
 *
 * Stalwart advertises these names for its own grants: `openid` is what makes
 * `offline_access` issue a refresh token, and `urn:ietf:params:oauth:scope:mail`
 * covers the JMAP mail capabilities the client calls. The JMAP capability URNs
 * (`urn:ietf:params:jmap:*`) are not scopes and are rejected by the server.
 */
export const STALWART_OAUTH_SCOPES = [
  'openid',
  'offline_access',
  'urn:ietf:params:oauth:scope:mail',
];

const PREFERRED_MAIL_SCOPES = [
  'urn:ietf:params:oauth:scope:mail',
  'mail',
];

/** Raised when discovery publishes scopes without any usable mail scope. */
export class OAuthMailScopeUnavailableError extends Error {
  constructor(scopesSupported: readonly string[]) {
    super(
      `Authorization server does not advertise a mail scope (scopes_supported: ${scopesSupported.join(', ') || 'empty'})`
    );
    this.name = 'OAuthMailScopeUnavailableError';
  }
}

/**
 * Derives the OAuth scopes to request from the authorization server metadata.
 *
 * Servers name their mail scope differently across versions, so the desired
 * scopes are intersected with discovery.scopes_supported. When the server
 * publishes scopes_supported without a mail scope, sign-in is refused instead
 * of asking for a scope the server cannot grant.
 *
 * Args:
 *   scopesSupported: scopes_supported value from the discovery document.
 *
 * Returns:
 *   Scopes to request; the default set only when scopes_supported is absent.
 *
 * Raises:
 *   OAuthMailScopeUnavailableError: scopes_supported is published but contains
 *     no mail scope.
 */
export function resolveOAuthScopes(scopesSupported?: readonly string[]): string[] {
  if (scopesSupported === undefined) {
    return [...STALWART_OAUTH_SCOPES];
  }

  const supportedList = Array.isArray(scopesSupported) ? scopesSupported : [];
  const supported = new Set(supportedList);
  const scopes: string[] = [];
  for (const scope of ['openid', 'offline_access']) {
    if (supported.has(scope)) scopes.push(scope);
  }

  const mailScope =
    PREFERRED_MAIL_SCOPES.find((scope) => supported.has(scope)) ??
    supportedList.find((scope) => /(?:^|[:/_])mail(?:$|[:/_])/i.test(scope));
  if (!mailScope) {
    throw new OAuthMailScopeUnavailableError(supportedList);
  }
  if (!scopes.includes(mailScope)) {
    scopes.push(mailScope);
  }

  return scopes;
}

/**
 * Build authorization URL with PKCE parameters
 */
export interface AuthorizationParams {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  codeChallenge: string;
}

export function buildAuthorizationUrl(params: AuthorizationParams): string {
  const url = new URL(params.authorizationEndpoint);
  
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', params.scopes.join(' '));
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  
  return url.toString();
}
