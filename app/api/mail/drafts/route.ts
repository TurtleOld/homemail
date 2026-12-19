import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { attachmentListSchema, toOutgoingAttachments } from '@/lib/attachment-input';
import { assertAttachmentLimits, AttachmentReferenceError } from '@/lib/attachment-limits';
import { AttachmentLimitError } from '@/lib/mail-request-limits';
import { signImageResourceToken } from '@/lib/protected-message-content';
import { PROTECTED_IMAGE_PATH } from '@/lib/sanitize';
import { DraftConflictError } from '@/providers/stalwart-jmap/stalwart-provider';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import { readBodyWithLimit } from '@/lib/request-body';

const MAX_DRAFT_REQUEST_BYTES = 35 * 1024 * 1024;
const MAX_DRAFT_DELETE_BODY_BYTES = 8 * 1024;
const MAX_DRAFT_HTML_CHARS = 10 * 1024 * 1024;
const MAX_DRAFT_RECIPIENTS = 100;
const MAX_EMAIL_LENGTH = 320;

const draftEmailSchema = z.string().email().max(MAX_EMAIL_LENGTH);

const draftSchema = z.object({
  id: z.string().max(512).optional(),
  to: z.array(draftEmailSchema).max(MAX_DRAFT_RECIPIENTS).optional().default([]),
  cc: z.array(draftEmailSchema).max(MAX_DRAFT_RECIPIENTS).optional(),
  bcc: z.array(draftEmailSchema).max(MAX_DRAFT_RECIPIENTS).optional(),
  subject: z.string().max(1000).optional().default(''),
  html: z.string().max(MAX_DRAFT_HTML_CHARS).optional().default(''),
  identityId: z.string().min(1).max(255).optional(),
  inReplyTo: z.string().max(1000).optional(),
  references: z.array(z.string().max(1000)).max(100).optional(),
  attachments: attachmentListSchema.optional(),
});

export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const clientIp = getClientIp(request);
  const rateLimit = checkRateLimit(`${session.accountId}:${clientIp}`, 'api', request, clientIp);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests', resetAt: rateLimit.resetAt },
      { status: 429 }
    );
  }

  try {
    const rawBody = await readBodyWithLimit(request, MAX_DRAFT_REQUEST_BYTES);
    if (rawBody === null) {
      return NextResponse.json({ error: 'Draft is too large' }, { status: 413 });
    }
    const body = JSON.parse(rawBody);
    const parsed = draftSchema.parse(body);

    const provider = getMailProviderForAccount(session.accountId);
    await assertAttachmentLimits(
      provider,
      session.accountId,
      parsed.attachments,
      parsed.id
    );
    const draft = {
      ...parsed,
      to: parsed.to && parsed.to.length > 0 ? parsed.to : [],
      cc: parsed.cc && parsed.cc.length > 0 ? parsed.cc : undefined,
      bcc: parsed.bcc && parsed.bcc.length > 0 ? parsed.bcc : undefined,
      subject: parsed.subject || '',
      html: parsed.html || '',
      attachments: toOutgoingAttachments(parsed.attachments),
    };
    const saved = await provider.saveDraft(session.accountId, draft);

    // Every save replaces the draft, so inline previews signed for the old draft
    // id would hit a deleted message; hand the composer fresh preview URLs.
    const attachments = saved.attachments?.map((attachment) => {
      if (attachment.disposition !== 'inline' || !attachment.blobId) return attachment;
      const token = signImageResourceToken({
        kind: 'cid',
        accountId: session.accountId,
        messageId: saved.id,
        attachmentId: attachment.blobId,
        ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
      });
      return { ...attachment, previewSrc: `${PROTECTED_IMAGE_PATH}${token}` };
    });

    return NextResponse.json({ success: true, id: saved.id, attachments });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      logger.error('[drafts] Validation error:', error.issues);
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    if (error instanceof AttachmentLimitError || error instanceof AttachmentReferenceError) {
      return NextResponse.json({ error: 'Invalid input', message: error.message }, { status: 400 });
    }
    logger.error('[drafts] Error saving draft:', error);
    // The draft was replaced by another window: the client has to reopen it
    // instead of retrying into a second copy.
    if (error instanceof DraftConflictError) {
      return NextResponse.json(
        { error: 'Draft conflict', message: error.message, code: 'draft_conflict' },
        { status: 409 }
      );
    }
    return NextResponse.json({ error: 'Failed to save draft' }, { status: 500 });
  }
}

const deleteDraftSchema = z.object({
  id: z.string().min(1).max(512),
});

export async function DELETE(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const clientIp = getClientIp(request);
  const rateLimit = checkRateLimit(`${session.accountId}:${clientIp}`, 'api', request, clientIp);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests', resetAt: rateLimit.resetAt },
      { status: 429 }
    );
  }

  try {
    let rawId = request.nextUrl.searchParams.get('id') ?? undefined;
    if (!rawId) {
      const rawBody = await readBodyWithLimit(request, MAX_DRAFT_DELETE_BODY_BYTES);
      if (rawBody === null) {
        return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
      }
      const body = (() => {
        try {
          return JSON.parse(rawBody) as { id?: unknown } | null;
        } catch {
          return null;
        }
      })();
      if (typeof body?.id === 'string') rawId = body.id;
    }
    const data = deleteDraftSchema.parse({ id: rawId });
    const provider = getMailProviderForAccount(session.accountId);
    await provider.deleteDraft(session.accountId, data.id);

    return NextResponse.json({ success: true });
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
    logger.error('[drafts] Error deleting draft:', error);
    return NextResponse.json({ error: 'Failed to delete draft' }, { status: 500 });
  }
}
