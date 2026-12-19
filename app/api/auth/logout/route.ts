import { NextResponse, type NextRequest } from 'next/server';
import { deleteSession, getSession } from '@/lib/session';
import { loadSessions } from '@/lib/storage';
import { OAuthTokenStore, withAccountTokenLock } from '@/lib/oauth-token-store';
import { OAuthJMAPClient } from '@/lib/oauth-jmap-client';
import { resolveOAuthDiscoveryUrls } from '@/lib/oauth-discovery';
import { validateOrigin } from '@/lib/csrf';
import { logger } from '@/lib/logger';

export async function POST(request: NextRequest) {
  // /api/auth/* skips the CSRF middleware, so the route itself has to refuse a
  // sign-out that another site triggered.
  if (!validateOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const session = await getSession();

  if (!session) {
    // The cookie may outlive its stored session; clearing it is the whole job.
    await deleteSession();
    return NextResponse.json({ success: true });
  }

  try {
    // Serialized with sign-in and token refresh for the same account: a refresh
    // that started before this logout must not store the token again afterwards.
    await withAccountTokenLock(session.accountId, async (lease) => {
      await lease?.assertHeld();
      const sessions = await loadSessions();

      if (sessions.has(session.sessionId)) {
        // Expiry is re-checked here: loadSessions filters at load time, so the
        // cache may still hold a session that expired since.
        const now = Date.now();
        const otherSessions = [...sessions.values()].filter(
          (stored) =>
            stored.sessionId !== session.sessionId &&
            stored.accountId === session.accountId &&
            stored.expiresAt > now
        ).length;

        // The account token is shared, so it may only go once no other device
        // is signed in.
        if (otherSessions === 0) {
          // The resolver is shared with sign-in and with the OAuth callback, so
          // revocation reaches the same authorization server they registered
          // the client at.
          const discoveryUrls = resolveOAuthDiscoveryUrls();
          const clientId = process.env.OAUTH_CLIENT_ID || 'mailclient';

          const tokenStore = new OAuthTokenStore();
          // The token this logout acts on is read once and passed along, so a
          // fresh sign-in during the revocation keeps its own token.
          const revokedToken = await tokenStore.getToken(session.accountId);

          // Best-effort token revocation at the authorization server
          await lease?.assertHeld();
          if (revokedToken && discoveryUrls.length > 0) {
            try {
              const oauthClient = new OAuthJMAPClient({
                discoveryUrl: discoveryUrls[0]!,
                discoveryUrls,
                clientId,
                baseUrl: process.env.STALWART_BASE_URL || '',
                accountId: session.accountId,
              });
              await oauthClient.revokeToken(revokedToken);
            } catch {
              // Non-fatal: proceed with local cleanup regardless
            }
          } else if (revokedToken) {
            logger.warn('[logout] No OAuth discovery URL configured, skipping token revocation');
          }

          await lease?.assertHeld();
          await tokenStore.deleteTokenIfMatches(session.accountId, revokedToken);
        }
      }
      // Without the stored record there is no session left to compare a token
      // against: an earlier sign-out already handled it, so only the cookie goes.

      // The session goes last: a failure above leaves it in place, so the user
      // can retry the sign-out instead of being left half signed out.
      await lease?.assertHeld();
      await deleteSession();
    });
  } catch (error) {
    logger.error('[logout] Failed to complete sign-out under the account lock:', error);
    return NextResponse.json({ error: 'Sign-out is temporarily unavailable' }, { status: 503 });
  }

  return NextResponse.json({ success: true });
}
