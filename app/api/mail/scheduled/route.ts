import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import {
  discardMigratedScheduledMessage,
  listMigratedScheduledMessages,
  migrateLegacyScheduledMessages,
  retryMigratedScheduledMessage,
} from '@/lib/scheduled-message-migration';
import type { DelayedSendCapability } from '@/providers/mail-provider';

const unavailableCapability: DelayedSendCapability = {
  supported: false,
  maxDelayedSend: 0,
  futureRelease: false,
  reason: 'capability-missing',
};

/**
 * Lists delayed submissions the server holds and capabilities of the account.
 */
export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const provider = getMailProviderForAccount(session.accountId);
    await migrateLegacyScheduledMessages(session.accountId, provider);
    const capability = provider.getDelayedSendCapability
      ? await provider.getDelayedSendCapability(session.accountId)
      : unavailableCapability;
    const items = provider.getScheduledSubmissions
      ? await provider.getScheduledSubmissions(session.accountId)
      : [];
    const migrated = await listMigratedScheduledMessages(session.accountId);
    return NextResponse.json({ items, capability, migrated });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    logger.error('[scheduled] Error listing scheduled messages:', error);
    return NextResponse.json({ error: 'Failed to load scheduled messages' }, { status: 500 });
  }
}

const actionSchema = z.object({
  action: z.enum(['retry', 'discard']),
  id: z.string().min(1).max(512),
});

/**
 * Resolves a migrated queue record that needs a user decision.
 */
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const data = actionSchema.parse(await request.json());
    if (data.action === 'discard') {
      await discardMigratedScheduledMessage(session.accountId, data.id);
      return NextResponse.json({ success: true });
    }

    const provider = getMailProviderForAccount(session.accountId);
    const retry = await retryMigratedScheduledMessage(session.accountId, data.id);
    if (retry === 'not_found') {
      return NextResponse.json({ error: 'Scheduled message not found', code: retry }, { status: 404 });
    }
    if (retry === 'not_retryable') {
      return NextResponse.json({ error: 'Scheduled message cannot be retried', code: retry }, { status: 409 });
    }
    await migrateLegacyScheduledMessages(session.accountId, provider);
    const migrated = await listMigratedScheduledMessages(session.accountId);
    const record = migrated.find((item) => item.id === data.id) ?? null;
    const outcome = !record
      ? 'migrated'
      : record.status === 'retained'
        ? 'retained'
        : 'failed';
    return NextResponse.json({ success: true, outcome, ...(record ? { record } : {}) });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    logger.error('[scheduled] Error resolving migrated message:', error);
    return NextResponse.json({ error: 'Failed to update scheduled message' }, { status: 500 });
  }
}
