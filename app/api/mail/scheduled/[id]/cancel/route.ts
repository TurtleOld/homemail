import { NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { ScheduledSendRecoveryError } from '@/providers/mail-provider';

/**
 * Cancels a pending delayed submission and returns its message to Drafts.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { id } = await params;
    const provider = getMailProviderForAccount(session.accountId);
    if (!provider.cancelScheduledSubmission) {
      return NextResponse.json(
        { error: 'Scheduled message cancellation is not supported' },
        { status: 400 },
      );
    }
    await provider.cancelScheduledSubmission(session.accountId, id);
    return NextResponse.json({ success: true });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    if (error instanceof ScheduledSendRecoveryError) {
      logger.error('[scheduled] Could not cancel scheduled message:', error);
      return NextResponse.json(
        { error: error.message, code: 'scheduled_send_canceled' },
        { status: 502 }
      );
    }
    const message = error instanceof Error ? error.message : '';
    if (message.includes('not found')) {
      return NextResponse.json({ error: 'Scheduled message not found' }, { status: 404 });
    }
    if (
      (error instanceof Error && error.name === 'SubmissionConflictError') ||
      message.includes('already been sent') ||
      message.includes('already been canceled') ||
      message.includes('cannotUnsend')
    ) {
      return NextResponse.json(
        { error: 'Scheduled message can no longer be canceled', code: 'cannot_unsend' },
        { status: 409 },
      );
    }
    logger.error('[scheduled] Error canceling scheduled message:', error);
    return NextResponse.json({ error: 'Failed to cancel scheduled message' }, { status: 500 });
  }
}
