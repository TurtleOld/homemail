import { NextResponse } from 'next/server';
import { deleteSession, getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';
import { OAuthTokenStore, withAccountTokenLock } from '@/lib/oauth-token-store';
import { logger } from '@/lib/logger';

/**
 * Report the signed-in account.
 *
 * Answers 401 only when the session itself is unusable — missing, or backed by a
 * grant the provider has confirmed dead — and drops that session so the login
 * page becomes reachable. A transient provider failure leaves the session alone
 * and answers 502: signing the user out over a timeout would cost them a fresh
 * authorization for nothing.
 */
export async function GET() {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const provider = getMailProviderForAccount(session.accountId);

    // Captured before the request: the provider answers about the record that
    // was stored at that moment, and only that record may be dropped if it
    // refuses the grant. A sign-in or a refresh that stores a newer token while
    // this request is in flight keeps its token.
    const tokenStore = new OAuthTokenStore();
    const observedToken = await tokenStore.getToken(session.accountId).catch(() => null);

    try {
      const account = await provider.getAccount(session.accountId);

      if (!account) {
        logger.error(`Account not found for accountId: ${session.accountId}`);
        return NextResponse.json({ error: 'Account not found' }, { status: 404 });
      }

      return NextResponse.json({
        id: account.id,
        email: account.email,
        displayName: account.displayName,
      });
    } catch (error) {
      if (error instanceof OAuthReauthorizationRequiredError) {
        // Keeping the session would bounce the user between the mail page and
        // sign-in, since the middleware bounces the other way. The revoked
        // token goes too: it cannot be revived and would only be retried.
        // The cleanup is serialized with sign-in and refresh for the account
        // and pinned to the record this request acted on, so a token stored by
        // a re-authorization is left alone.
        try {
          await withAccountTokenLock(session.accountId, async (lease) => {
            await lease?.assertHeld();
            await tokenStore.deleteTokenIfMatches(session.accountId, observedToken);
            await lease?.assertHeld();
            await deleteSession();
          });
        } catch (error: unknown) {
          logger.warn(
            '[api/auth/me] Failed to drop the rejected OAuth token:',
            error instanceof Error ? error.message : error
          );
          // A 401 still carrying the session cookie traps the browser in a
          // /login <-> /mail redirect loop; report a retryable outage instead.
          return NextResponse.json(
            { error: 'Session cleanup temporarily unavailable', retryable: true },
            { status: 503 }
          );
        }
        logger.info(`[api/auth/me] Cleared an unusable session for ${session.accountId}`);
        return NextResponse.json(
          { error: 'OAuth authorization required', requiresOAuth: true },
          { status: 401 }
        );
      }

      logger.error(
        `Error getting account for ${session.accountId}:`,
        error instanceof Error ? error.message : error
      );
      return NextResponse.json({ error: 'Mailbox provider unavailable' }, { status: 502 });
    }
  } catch (error) {
    logger.error('Error in /api/auth/me:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
