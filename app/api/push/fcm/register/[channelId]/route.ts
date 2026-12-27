import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateStalwartBearer,
  deleteFcmChannelForOwner,
  fcmChannelIdSchema,
} from '@/lib/fcm-push-relay';
import { logger } from '@/lib/logger';

/**
 * Removes an FCM push channel owned by the authenticated Stalwart account.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ channelId: string }> }
) {
  const auth = await authenticateStalwartBearer(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const { channelId: rawChannelId } = await params;
  const parsedChannelId = fcmChannelIdSchema.safeParse(rawChannelId);
  if (!parsedChannelId.success) {
    return NextResponse.json({ error: 'Invalid channelId' }, { status: 400 });
  }

  try {
    const result = await deleteFcmChannelForOwner({
      owner: auth.owner,
      channelId: parsedChannelId.data,
    });
    if (result === 'not_found') {
      return NextResponse.json({ error: 'Channel not found' }, { status: 404 });
    }
    if (result === 'forbidden') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    logger.error('[fcm push] Failed to delete channel', {
      message: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Failed to delete push channel' }, { status: 500 });
  }
}
