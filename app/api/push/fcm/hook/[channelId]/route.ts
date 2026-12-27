import { NextRequest, NextResponse } from 'next/server';
import {
  deleteFcmChannel,
  fcmChannelIdSchema,
  getFcmChannel,
} from '@/lib/fcm-push-relay';
import { FcmNotConfiguredError, sendPushToToken } from '@/lib/firebase-fcm';
import { logger } from '@/lib/logger';

/**
 * Handles Stalwart JMAP PushSubscription callbacks by sending a data-only FCM ping.
 *
 * Returns `410 Gone` after deleting the channel when FCM reports the token as
 * `UNREGISTERED` or `404`, signaling Stalwart (RFC 8030) to drop the subscription.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ channelId: string }> }
) {
  const { channelId: rawChannelId } = await params;
  const parsedChannelId = fcmChannelIdSchema.safeParse(rawChannelId);
  if (!parsedChannelId.success) {
    return NextResponse.json({ error: 'Channel not found' }, { status: 404 });
  }

  const channelId = parsedChannelId.data;

  try {
    const channel = await getFcmChannel(channelId);
    if (!channel) {
      return NextResponse.json({ error: 'Channel not found' }, { status: 404 });
    }

    const result = await sendPushToToken({ token: channel.fcmToken });
    if (result === 'unregistered') {
      await deleteFcmChannel(channelId);
      return NextResponse.json({ error: 'Gone' }, { status: 410 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof FcmNotConfiguredError) {
      return NextResponse.json({ error: 'FCM is not configured' }, { status: 503 });
    }

    logger.error('[fcm push] Failed to deliver push hook', {
      message: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Failed to deliver push notification' }, { status: 502 });
  }
}
