/**
 * Bind an OAuth authorization flow to the browser that started it.
 *
 * The state travels to the callback through the URL only, so without a copy
 * bound to the browser any state can be replayed from another client, which is
 * enough to land a victim in the attacker's account (login CSRF).
 */

import { cookies } from 'next/headers';
import { timingSafeEqual } from './security-utils';

// The __Host- prefix keeps a sibling host from overwriting the cookie, but it
// is only accepted by browsers together with Secure and Path=/, so plain HTTP
// (local development) has to use the unprefixed name.
const SECURE_COOKIE_NAME = '__Host-oauth_state';
const PLAIN_COOKIE_NAME = 'oauth_state';

// Matches the lifetime of the stored state, so the cookie never outlives it.
const OAUTH_STATE_MAX_AGE_SECONDS = 10 * 60;

/**
 * Cookie attributes shared by every write of the state cookie.
 *
 * Returns:
 *   httpOnly, same-site attributes matching the transport in use.
 */
function cookieAttributes() {
  const isProduction = process.env.NODE_ENV === 'production';
  const secure = isProduction || process.env.USE_HTTPS === 'true';
  return {
    httpOnly: true,
    secure,
    sameSite: 'lax' as const,
    // Required by the __Host- prefix: Path=/ and no Domain attribute.
    path: '/',
  };
}

/**
 * Name of the state cookie for the current transport.
 *
 * Returns:
 *   `__Host-oauth_state` over HTTPS, `oauth_state` on plain HTTP.
 */
export function getOAuthStateCookieName(): string {
  return cookieAttributes().secure ? SECURE_COOKIE_NAME : PLAIN_COOKIE_NAME;
}

/**
 * Remember the state in the browser that started the authorization.
 *
 * Args:
 *   state: State generated for this authorization request.
 */
export async function setOAuthStateCookie(state: string): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.set(getOAuthStateCookieName(), state, {
    ...cookieAttributes(),
    maxAge: OAUTH_STATE_MAX_AGE_SECONDS,
  });
}

/**
 * Read the state cookie without changing it.
 *
 * The caller decides when the state is spent, so a callback that does not
 * belong to this browser cannot cancel the flow that is running in another tab.
 *
 * Returns:
 *   The stored state, or undefined when the request carried no cookie.
 */
export async function getOAuthStateCookie(): Promise<string | undefined> {
  const cookieStore = await cookies();
  return cookieStore.get(getOAuthStateCookieName())?.value;
}

/**
 * Drop the state cookie once the browser has proven it owns the flow.
 *
 * The cookie is rewritten with the same attributes rather than deleted: a
 * `__Host-` cookie is only matched by a write that carries Secure and Path=/.
 */
export async function clearOAuthStateCookie(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.set(getOAuthStateCookieName(), '', {
    ...cookieAttributes(),
    maxAge: 0,
    expires: new Date(0),
  });
}

/**
 * Compare the cookie state with the state from the callback query.
 *
 * Args:
 *   cookieState: State read from the cookie, if any.
 *   queryState: State that arrived in the query string.
 *
 * Returns:
 *   True when both are present and identical.
 */
export function isOAuthStateCookieMatch(
  cookieState: string | undefined,
  queryState: string
): boolean {
  if (!cookieState) {
    return false;
  }
  return timingSafeEqual(cookieState, queryState);
}
