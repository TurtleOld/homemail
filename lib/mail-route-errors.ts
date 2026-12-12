import { NextResponse } from 'next/server';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

/**
 * Builds the reply a mail route sends when the stored grant is unusable.
 *
 * A route reports this before its own failure handling, so the client is told
 * to authorize again instead of showing a server error the user cannot act on.
 * Every other failure is left to the route, which knows what its own answer
 * should say.
 *
 * Args:
 *   error: Failure a route caught.
 *
 * Returns:
 *   A 401 reply when the grant needs a new authorization, otherwise null.
 */
export function oauthReauthorizationResponse(error: unknown): NextResponse | null {
  if (!(error instanceof OAuthReauthorizationRequiredError)) {
    return null;
  }

  const headers = new Headers();
  headers.set('Cache-Control', 'no-store');

  return NextResponse.json(
    { error: 'OAuth authorization required', requiresOAuth: true },
    { status: 401, headers }
  );
}
