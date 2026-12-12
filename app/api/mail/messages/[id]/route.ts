import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { readStorage } from '@/lib/storage';
import { logger } from '@/lib/logger';
import { protectMessageForDelivery } from '@/lib/protected-message-content';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { id } = await params;
    const provider = getMailProviderForAccount(session.accountId);
    const message = await provider.getMessage(session.accountId, id);

    if (!message) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    const messageLabels = await readStorage<Record<string, string[]>>(
      `messageLabels:${session.accountId}`,
      {}
    );

    message.labels = messageLabels[id] || [];

    return NextResponse.json(
      protectMessageForDelivery(message, session.accountId, { remoteImagesEnabled: true })
    );
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    logger.error('[Message] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
