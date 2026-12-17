import { NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

/**
 * Releases a held submission immediately.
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
    if (!provider.sendScheduledSubmissionNow) {
      return NextResponse.json(
        { error: 'Sending a scheduled message immediately is not supported' },
        { status: 400 },
      );
    }
    const result = await provider.sendScheduledSubmissionNow(session.accountId, id);
    const messageId = typeof result === 'string' ? result : result.messageId;
    return NextResponse.json({ success: true, messageId });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    const message = error instanceof Error ? error.message : '';
    if (message.includes('not found')) {
      return NextResponse.json({ error: 'Scheduled message not found' }, { status: 404 });
    }
    if (
      error instanceof Error &&
      (error.name === 'SubmissionConflictError' ||
        message.includes('already been sent') ||
        message.includes('already been canceled'))
    ) {
      return NextResponse.json(
        { error: 'Scheduled message is no longer pending', code: 'submission_conflict' },
        { status: 409 },
      );
    }
    logger.error('[scheduled] Error sending scheduled message now:', error);
    return NextResponse.json({ error: 'Failed to send scheduled message' }, { status: 500 });
  }
}
