import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { attachmentListSchema, toOutgoingAttachments } from '@/lib/attachment-input';
import { DraftConflictError } from '@/providers/stalwart-jmap/stalwart-provider';

const draftSchema = z.object({
  id: z.string().optional(),
  to: z.array(z.string().email()).optional().default([]),
  cc: z.array(z.string().email()).optional(),
  bcc: z.array(z.string().email()).optional(),
  subject: z.string().optional().default(''),
  html: z.string().optional().default(''),
  attachments: attachmentListSchema.optional(),
});

export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json();
    const parsed = draftSchema.parse(body);

    const provider = getMailProviderForAccount(session.accountId);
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

    return NextResponse.json({ success: true, id: saved.id, attachments: saved.attachments });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    if (error instanceof z.ZodError) {
      logger.error('[drafts] Validation error:', error.issues);
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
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
    const errorMessage = error instanceof Error ? error.message : 'Internal server error';
    return NextResponse.json(
      { error: 'Failed to save draft', message: errorMessage },
      { status: 500 }
    );
  }
}
