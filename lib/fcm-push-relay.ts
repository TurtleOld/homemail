import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { logger } from './logger';
import { getPublicBaseUrl } from './public-url';
import {
  deleteStorage,
  readEncryptedStorage,
  withStorageLock,
  writeEncryptedStorage,
} from './storage';

const JMAP_SESSION_TIMEOUT_MS = 10_000;
const CHANNEL_STORAGE_PREFIX = 'fcm-push-channel:';

/** Maximum JSON body size accepted by FCM registration endpoints. */
export const FCM_REGISTER_MAX_BODY_BYTES = 16 * 1024;

/** Validation schema for a relay channel identifier. */
export const fcmChannelIdSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{64}$/, 'Invalid channelId');

/** Validation schema for `POST /api/push/fcm/register`. */
export const fcmRegisterBodySchema = z.object({
  fcmToken: z.string().trim().min(1).max(4096),
  channelId: fcmChannelIdSchema.optional(),
});

/** Validation schema for `PUT /api/push/fcm/register`. */
export const fcmUpdateBodySchema = z.object({
  channelId: fcmChannelIdSchema,
  fcmToken: z.string().trim().min(1).max(4096),
});

/** Persisted relay registration binding a channel URL to a device token and owner. */
export interface FcmPushChannelRecord {
  channelId: string;
  fcmToken: string;
  owner: string;
  updatedAt: number;
}

interface JmapSessionIdentityResponse {
  username?: string;
  primaryAccounts?: {
    mail?: string;
    [capability: string]: string | undefined;
  };
  accounts?: Record<string, unknown>;
}

/**
 * Result of authenticating a bearer token against Stalwart's JMAP session.
 */
export type StalwartAuthResult =
  | { ok: true; owner: string }
  | { ok: false; status: 401 | 502; error: string };

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

function channelStorageKey(channelId: string): string {
  return `${CHANNEL_STORAGE_PREFIX}${channelId}`;
}

/**
 * Extracts a Bearer token from the `Authorization` header.
 *
 * Args:
 *   request: Incoming request.
 *
 * Returns:
 *   The trimmed token string, or null when missing or malformed.
 */
export function getBearerToken(request: NextRequest): string | null {
  const authorization = request.headers.get('authorization') || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

/**
 * Verifies a Stalwart OAuth access token via the JMAP session endpoint.
 *
 * Args:
 *   request: Incoming request carrying `Authorization: Bearer <token>`.
 *
 * Returns:
 *   The canonical owner identifier (`accountId` or `username`) on success, or
 *   an HTTP failure status when the token is missing, rejected, or Stalwart is
 *   unreachable.
 */
export async function authenticateStalwartBearer(
  request: NextRequest
): Promise<StalwartAuthResult> {
  const accessToken = getBearerToken(request);
  if (!accessToken) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  const baseUrl = trimTrailingSlashes(process.env.STALWART_BASE_URL?.trim() || 'http://stalwart:8080');
  const sessionUrl = `${baseUrl}/jmap/session`;

  let response: Response;
  try {
    response = await fetch(sessionUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(JMAP_SESSION_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn('[fcm push] Failed to reach Stalwart JMAP session', {
      message: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, status: 502, error: 'Mail server unavailable' };
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  if (!response.ok) {
    logger.warn('[fcm push] Stalwart JMAP session returned unexpected status', {
      status: response.status,
    });
    return { ok: false, status: 502, error: 'Mail server unavailable' };
  }

  let session: JmapSessionIdentityResponse;
  try {
    session = (await response.json()) as JmapSessionIdentityResponse;
  } catch {
    return { ok: false, status: 502, error: 'Invalid JMAP session response' };
  }

  const accountKeys = session.accounts ? Object.keys(session.accounts) : [];
  const owner =
    session.primaryAccounts?.mail?.trim() ||
    accountKeys.find((key) => key.trim().length > 0)?.trim() ||
    session.username?.trim();

  if (!owner) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  return { ok: true, owner };
}

/**
 * Generates a cryptographically strong 32-byte hex channel identifier.
 *
 * Returns:
 *   64 lowercase hexadecimal characters.
 */
export function generateChannelId(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Builds the public JMAP PushSubscription callback URL for a channel.
 *
 * Args:
 *   request: Incoming registration request.
 *   channelId: Channel identifier stored in the relay.
 *
 * Returns:
 *   Absolute callback URL pointing at `/api/push/fcm/hook/<channelId>`.
 */
export function buildFcmHookUrl(request: NextRequest, channelId: string): string {
  const baseUrl = getPublicBaseUrl(request);
  return `${baseUrl}/api/push/fcm/hook/${encodeURIComponent(channelId)}`;
}

/**
 * Reads a stored FCM push channel record.
 *
 * Args:
 *   channelId: Channel identifier.
 *
 * Returns:
 *   The persisted record, or null if absent.
 */
export async function getFcmChannel(channelId: string): Promise<FcmPushChannelRecord | null> {
  return readEncryptedStorage<FcmPushChannelRecord | null>(channelStorageKey(channelId), null);
}

/**
 * Registers a new FCM push channel or updates an existing channel owned by the caller.
 *
 * Args:
 *   owner: Authenticated Stalwart account identifier.
 *   fcmToken: Device FCM registration token.
 *   channelId: Optional existing channel identifier to update.
 *
 * Returns:
 *   The saved record, or `{ status: 'forbidden' }` when `channelId` belongs to
 *   another account.
 */
export async function registerFcmChannel({
  owner,
  fcmToken,
  channelId,
}: {
  owner: string;
  fcmToken: string;
  channelId?: string;
}): Promise<{ status: 'ok'; record: FcmPushChannelRecord } | { status: 'forbidden' }> {
  const resolvedChannelId = channelId ?? generateChannelId();
  const key = channelStorageKey(resolvedChannelId);

  return withStorageLock(key, async () => {
    const existing = await readEncryptedStorage<FcmPushChannelRecord | null>(key, null);
    if (existing && existing.owner !== owner) {
      return { status: 'forbidden' };
    }

    const record: FcmPushChannelRecord = {
      channelId: resolvedChannelId,
      fcmToken,
      owner,
      updatedAt: Date.now(),
    };
    await writeEncryptedStorage(key, record);
    return { status: 'ok', record };
  });
}

/**
 * Updates the FCM token for an existing channel owned by the caller.
 *
 * Args:
 *   owner: Authenticated Stalwart account identifier.
 *   channelId: Channel identifier to update.
 *   fcmToken: New device FCM registration token.
 *
 * Returns:
 *   The updated record, `'not_found'` if absent, or `'forbidden'` if owned by
 *   another account.
 */
export async function updateFcmChannel({
  owner,
  channelId,
  fcmToken,
}: {
  owner: string;
  channelId: string;
  fcmToken: string;
}): Promise<
  { status: 'ok'; record: FcmPushChannelRecord } | { status: 'not_found' } | { status: 'forbidden' }
> {
  const key = channelStorageKey(channelId);

  return withStorageLock(key, async () => {
    const existing = await readEncryptedStorage<FcmPushChannelRecord | null>(key, null);
    if (!existing) {
      return { status: 'not_found' };
    }
    if (existing.owner !== owner) {
      return { status: 'forbidden' };
    }

    const record: FcmPushChannelRecord = {
      ...existing,
      fcmToken,
      updatedAt: Date.now(),
    };
    await writeEncryptedStorage(key, record);
    return { status: 'ok', record };
  });
}

/**
 * Deletes an FCM push channel if it exists and is owned by the caller.
 *
 * Args:
 *   owner: Authenticated Stalwart account identifier.
 *   channelId: Channel identifier to remove.
 *
 * Returns:
 *   `'ok'` when removed, `'not_found'` if absent, or `'forbidden'` if owned by
 *   another account.
 */
export async function deleteFcmChannelForOwner({
  owner,
  channelId,
}: {
  owner: string;
  channelId: string;
}): Promise<'ok' | 'not_found' | 'forbidden'> {
  const key = channelStorageKey(channelId);

  return withStorageLock(key, async () => {
    const existing = await readEncryptedStorage<FcmPushChannelRecord | null>(key, null);
    if (!existing) {
      return 'not_found';
    }
    if (existing.owner !== owner) {
      return 'forbidden';
    }

    await deleteStorage(key);
    return 'ok';
  });
}

/**
 * Removes an FCM push channel unconditionally (used when FCM reports a dead token).
 *
 * Args:
 *   channelId: Channel identifier to remove.
 */
export async function deleteFcmChannel(channelId: string): Promise<void> {
  await deleteStorage(channelStorageKey(channelId));
}
