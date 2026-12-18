import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { getSession } from '@/lib/session';
import { logger } from '@/lib/logger';
import { protectMessageForDelivery } from '@/lib/protected-message-content';
import { labelsFromKeywords, loadLabels } from '@/lib/label-store';
import { waitForLegacyMessageLabelsMigration } from '@/lib/label-migration';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

const paramsSchema = z.object({
  threadId: z.string().min(1).max(512),
});

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(50),
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ threadId: string }> }
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsedParams = paramsSchema.safeParse(await params);
  const parsedQuery = querySchema.safeParse({
    limit: request.nextUrl.searchParams.get('limit') || undefined,
  });
  if (!parsedParams.success || !parsedQuery.success) {
    return NextResponse.json({ error: 'Invalid thread request' }, { status: 400 });
  }

  const provider = getMailProviderForAccount(session.accountId);

  let thread;
  let labels: Awaited<ReturnType<typeof loadLabels>> = [];
  try {
    await waitForLegacyMessageLabelsMigration(session.accountId, provider);
    labels = await loadLabels(session.accountId);
    thread = await provider.getThread(
      session.accountId,
      parsedParams.data.threadId,
      parsedQuery.data.limit
    );
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    logger.error('[ThreadRoute] Failed to load thread', {
      threadId: parsedParams.data.threadId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Failed to load thread' }, { status: 502 });
  }

  if (!thread) {
    return NextResponse.json({ error: 'Thread not found' }, { status: 404 });
  }

  return NextResponse.json({
    ...thread,
    messages: thread.messages.map((message) => {
      message.labels = labelsFromKeywords(message.keywords, labels);
      return protectMessageForDelivery(message, session.accountId, { remoteImagesEnabled: true });
    }),
  });
}
