import { NextResponse } from 'next/server';
import { deleteSession, getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';
import { OAuthTokenStore } from '@/lib/oauth-token-store';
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
        await deleteSession();
        await new OAuthTokenStore().deleteToken(session.accountId).catch((error: unknown) => {
          logger.warn(
            '[api/auth/me] Failed to drop the rejected OAuth token:',
            error instanceof Error ? error.message : error
          );
        });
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
