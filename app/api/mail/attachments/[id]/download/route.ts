import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import { AttachmentMissingError } from '@/providers/mail-provider';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { safeMime, sanitizeFilename } from '@/lib/attachment-headers';

/**
 * RFC 5987 percent-encode a string for use in `filename*=UTF-8''…`
 * Only unreserved characters (A-Z a-z 0-9 - _ . ~ ! $ & + = : @ /) are
 * left as-is; everything else is %-encoded.
 *
 * Returns an empty string for a value the encoder refuses, which leaves the
 * ASCII `filename=` fallback as the only name.
 */
function encodeRfc5987(value: string): string {
  try {
    return encodeURIComponent(value).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );
  } catch {
    // A lone surrogate cannot be percent-encoded.
    return '';
  }
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ip = getClientIp(request);
  const rl = checkRateLimit(ip, 'api', request);
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
  }

  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { id } = await params;
    const searchParams = request.nextUrl.searchParams;
    const messageId = searchParams.get('messageId');

    if (!messageId) {
      return NextResponse.json({ error: 'messageId required' }, { status: 400 });
    }

    const provider =
      getMailProviderForAccount(session.accountId);

    let attachment;
    try {
      attachment = await provider.getAttachmentStream(session.accountId, messageId, id);
    } catch (error) {
      const reauthorization = oauthReauthorizationResponse(error);
      if (reauthorization) {
        return reauthorization;
      }

      logger.error('[AttachmentDownload] Failed to look up attachment', {
        attachmentId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return NextResponse.json({ error: 'Failed to retrieve attachment' }, { status: 502 });
    }

    if (!attachment) {
      logger.warn('[AttachmentDownload] Attachment not found', { attachmentId: id, accountId: session.accountId });
      return NextResponse.json({ error: 'Attachment not found' }, { status: 404 });
    }

    const mime = safeMime(attachment.mime);
    const sanitized = sanitizeFilename(attachment.filename);
    // ASCII-only fallback for filename= (strip non-ASCII chars)
    const safeAscii = sanitized.replace(/[^\x20-\x7E]/g, '').trim() || 'attachment';
    const encoded = encodeRfc5987(sanitized);

    // Use both filename= (ASCII fallback) and filename*= (UTF-8, RFC 5987).
    const disposition = encoded
      ? `attachment; filename="${safeAscii}"; filename*=UTF-8''${encoded}`
      : `attachment; filename="${safeAscii}"`;

    // Content-Length is left to the streamed body: the size the server
    // reported for the part is metadata, and a mismatch truncates the file.
    const headers = new Headers();
    headers.set('Content-Type', mime);
    headers.set('Content-Disposition', disposition);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Cache-Control', 'private, no-cache, no-store, must-revalidate');

    let stream: ReadableStream<Uint8Array>;
    try {
      stream = await attachment.openStream();
    } catch (error) {
      const reauthorization = oauthReauthorizationResponse(error);
      if (reauthorization) {
        return reauthorization;
      }

      if (error instanceof AttachmentMissingError) {
        logger.warn('[AttachmentDownload] Attachment content is gone', { attachmentId: id });
        return NextResponse.json({ error: 'Attachment not found' }, { status: 404 });
      }
      logger.error('[AttachmentDownload] Failed to open attachment content', {
        attachmentId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return NextResponse.json({ error: 'Failed to retrieve attachment' }, { status: 502 });
    }

    return new NextResponse(stream, { headers });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    logger.error('[AttachmentDownload] Internal error', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
