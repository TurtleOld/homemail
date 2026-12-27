import { NextRequest, NextResponse } from 'next/server';
import {
  FCM_REGISTER_MAX_BODY_BYTES,
  authenticateStalwartBearer,
  buildFcmHookUrl,
  fcmRegisterBodySchema,
  fcmUpdateBodySchema,
  registerFcmChannel,
  updateFcmChannel,
} from '@/lib/fcm-push-relay';
import { logger } from '@/lib/logger';
import { readBodyWithLimit } from '@/lib/request-body';

/**
 * Registers a new FCM push channel or updates an existing one owned by the caller.
 */
export async function POST(request: NextRequest) {
  const auth = await authenticateStalwartBearer(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const rawBody = await readBodyWithLimit(request, FCM_REGISTER_MAX_BODY_BYTES);
  if (rawBody === null) {
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = fcmRegisterBodySchema.safeParse(parsedJson);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  try {
    const result = await registerFcmChannel({
      owner: auth.owner,
      fcmToken: parsed.data.fcmToken,
      channelId: parsed.data.channelId,
    });
    if (result.status === 'forbidden') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { channelId } = result.record;
    return NextResponse.json({
      channelId,
      hookUrl: buildFcmHookUrl(request, channelId),
    });
  } catch (error) {
    logger.error('[fcm push] Failed to register channel', {
      message: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Failed to register push channel' }, { status: 500 });
  }
}

/**
 * Updates the FCM token of an existing push channel owned by the caller.
 */
export async function PUT(request: NextRequest) {
  const auth = await authenticateStalwartBearer(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const rawBody = await readBodyWithLimit(request, FCM_REGISTER_MAX_BODY_BYTES);
  if (rawBody === null) {
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = fcmUpdateBodySchema.safeParse(parsedJson);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  try {
    const result = await updateFcmChannel({
      owner: auth.owner,
      channelId: parsed.data.channelId,
      fcmToken: parsed.data.fcmToken,
    });
    if (result.status === 'not_found') {
      return NextResponse.json({ error: 'Channel not found' }, { status: 404 });
    }
    if (result.status === 'forbidden') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { channelId } = result.record;
    return NextResponse.json({
      channelId,
      hookUrl: buildFcmHookUrl(request, channelId),
    });
  } catch (error) {
    logger.error('[fcm push] Failed to update channel', {
      message: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Failed to update push channel' }, { status: 500 });
  }
}
