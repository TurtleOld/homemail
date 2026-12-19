import { NextRequest, NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { getClientIp } from '@/lib/client-ip';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { fetchProtectedImage, ProtectedImageError, validateImageBytes } from '@/lib/protected-image-fetcher';
import { verifyImageResourceToken } from '@/lib/protected-message-content';
import { checkRateLimit } from '@/lib/rate-limit';
import { getSession } from '@/lib/session';
import { MAX_INLINE_IMAGE_BYTES } from '@/lib/mail-request-limits';
const QUIET_PLACEHOLDER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8xWAAAAAElFTkSuQmCC',
  'base64',
);

function imageResponse(data: Buffer, mime: string, cacheControl: string, status = 'ok'): NextResponse {
  // No explicit Content-Length: a manually-set length can go stale if a
  // proxy or Next's own compress layer re-encodes the body, producing a
  // truncated/corrupt image in the browser. Let the runtime compute it
  // from the actual bytes on the wire.
  return new NextResponse(new Uint8Array(data), {
    headers: {
      'Content-Type': mime,
      'Cache-Control': cacheControl,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-HomeMail-Image-Status': status,
    },
  });
}

/**
 * Reads an attachment stream until it ends or exceeds the byte limit.
 *
 * Args:
 *   stream: Attachment content stream.
 *   maxBytes: Largest content accepted.
 *
 * Returns:
 *   The content, or null when the stream is larger than the limit. The stream
 *   is cancelled as soon as the limit is crossed.
 */
async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Buffer | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The lock is already gone when the stream was cancelled.
    }
  }
  return Buffer.concat(chunks);
}

function placeholder(reason: string, token?: string, observable = true): NextResponse {
  if (observable) {
    logger.warn('[ProtectedImage]', {
      event: 'image_rejected',
      reason,
      tokenId: token ? crypto.createHash('sha256').update(token).digest('hex').slice(0, 12) : undefined,
    });
  }
  return imageResponse(QUIET_PLACEHOLDER, 'image/png', 'private, no-store', 'placeholder');
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;

  const session = await getSession(request);
  if (!session) return placeholder('unauthorized', token, false);

  const clientIp = getClientIp(request);
  const rateLimit = checkRateLimit(
    `${session.accountId}:${clientIp}`,
    'image_resource',
    request,
    clientIp
  );
  if (!rateLimit.allowed) return placeholder('rate_limited', token);

  const payload = verifyImageResourceToken(token);
  if (!payload || payload.accountId !== session.accountId) return placeholder('invalid_token', token);

  try {
    if (payload.kind === 'external') {
      const result = await fetchProtectedImage(payload.url);
      logger.info('[ProtectedImage]', {
        event: 'image_fetched',
        kind: 'external',
        cache: result.cacheStatus,
        tokenId: crypto.createHash('sha256').update(token).digest('hex').slice(0, 12),
      });
      return imageResponse(result.data, result.mime, 'private, max-age=600');
    }

    const provider = getMailProviderForAccount(session.accountId);
    const attachment = await provider.getAttachmentStream(
      session.accountId,
      payload.messageId,
      payload.attachmentId,
    );
    if (!attachment || attachment.size > MAX_INLINE_IMAGE_BYTES) {
      return placeholder('cid_unavailable', token);
    }
    const data = await readStreamWithLimit(await attachment.openStream(), MAX_INLINE_IMAGE_BYTES);
    if (!data) return placeholder('cid_unavailable', token);
    const mime = validateImageBytes(data, attachment.mime);
    return imageResponse(data, mime, 'private, max-age=600');
  } catch (error) {
    return placeholder(error instanceof ProtectedImageError ? error.code : 'resource_failed', token);
  }
}
