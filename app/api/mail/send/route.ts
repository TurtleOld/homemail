import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { validateEmailList, sanitizeEmail } from '@/lib/email-validator';
import { attachmentListSchema, toOutgoingAttachments } from '@/lib/attachment-input';
import { assertAttachmentLimits, AttachmentReferenceError } from '@/lib/attachment-limits';
import { AttachmentLimitError } from '@/lib/mail-request-limits';
import { SecurityLogger } from '@/lib/security-logger';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import {
  DelayedSendError,
  SendUnknownError,
  type DelayedSendCapability,
} from '@/providers/mail-provider';

const sendSchema = z.object({
  to: z.array(z.string()).min(1),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  subject: z.string().trim().min(1).max(1000),
  html: z.string().max(10 * 1024 * 1024),
  draftId: z.string().optional(),
  identityId: z.string().min(1).max(255).optional(),
  scheduledSend: z.object({
    enabled: z.boolean(),
    sendAt: z.string().datetime(),
  }).optional(),
  holdForSeconds: z.number().int().min(1).max(300).optional(),
  attachments: attachmentListSchema.optional(),
  requestReadReceipt: z.boolean().optional(),
  inReplyTo: z.string().max(1000).optional(),
  references: z.array(z.string().max(1000)).max(100).optional(),
});

export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const clientIp = getClientIp(request);
  const rateLimit = checkRateLimit(
    `${session.accountId}:${clientIp}`,
    'send',
    request,
    clientIp
  );
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests', resetAt: rateLimit.resetAt },
      { status: 429 }
    );
  }

  try {
    const body = await request.json();
    const data = sendSchema.parse(body);

    const toValidation = validateEmailList(data.to);
    if (!toValidation.valid) {
      SecurityLogger.logSuspiciousActivity(request, 'Invalid email addresses in to field', {
        invalidEmails: toValidation.invalidEmails,
      });
      return NextResponse.json(
        { 
          error: 'Invalid email addresses',
          details: toValidation.invalidEmails 
        },
        { status: 400 }
      );
    }

    const ccValidation = data.cc ? validateEmailList(data.cc) : { valid: true, validEmails: [], invalidEmails: [] };
    if (!ccValidation.valid) {
      SecurityLogger.logSuspiciousActivity(request, 'Invalid email addresses in cc field', {
        invalidEmails: ccValidation.invalidEmails,
      });
      return NextResponse.json(
        { 
          error: 'Invalid email addresses in CC',
          details: ccValidation.invalidEmails 
        },
        { status: 400 }
      );
    }

    const bccValidation = data.bcc ? validateEmailList(data.bcc) : { valid: true, validEmails: [], invalidEmails: [] };
    if (!bccValidation.valid) {
      SecurityLogger.logSuspiciousActivity(request, 'Invalid email addresses in bcc field', {
        invalidEmails: bccValidation.invalidEmails,
      });
      return NextResponse.json(
        { 
          error: 'Invalid email addresses in BCC',
          details: bccValidation.invalidEmails 
        },
        { status: 400 }
      );
    }

    const validatedData = {
      ...data,
      to: toValidation.validEmails,
      cc: ccValidation.validEmails.length > 0 ? ccValidation.validEmails : undefined,
      bcc: bccValidation.validEmails.length > 0 ? bccValidation.validEmails : undefined,
    };

    await assertAttachmentLimits(
      getMailProviderForAccount(session.accountId),
      session.accountId,
      validatedData.attachments,
      validatedData.draftId
    );

    const provider = getMailProviderForAccount(session.accountId);
    let scheduledAt: string | undefined;
    let holdForSeconds: number | undefined;

    const delayedCapability = async (): Promise<DelayedSendCapability | null> =>
      provider.getDelayedSendCapability
        ? provider.getDelayedSendCapability(session.accountId)
        : null;

    if (validatedData.scheduledSend?.enabled) {
      const sendAt = new Date(validatedData.scheduledSend.sendAt);
      if (sendAt.getTime() <= Date.now()) {
        return NextResponse.json({ error: 'Scheduled send time must be in the future' }, { status: 400 });
      }

      const capability = await delayedCapability();
      if (!capability?.supported) {
        const code =
          capability?.reason === 'capability-missing'
            ? 'submission_capability_missing'
            : 'future_release_unsupported';
        return NextResponse.json(
          {
            error: 'Delayed sending is not available for this account',
            code,
          },
          { status: 400 }
        );
      }
      const delaySeconds = Math.ceil((sendAt.getTime() - Date.now()) / 1000);
      if (delaySeconds > capability.maxDelayedSend) {
        return NextResponse.json(
          {
            error: `Scheduled send exceeds the maximum delay of ${capability.maxDelayedSend} seconds`,
            code: 'delay_exceeds_maximum',
            maxDelayedSend: capability.maxDelayedSend,
          },
          { status: 400 }
        );
      }
      scheduledAt = sendAt.toISOString();
    } else if (validatedData.holdForSeconds !== undefined) {
      const capability = await delayedCapability();
      if (!capability?.supported || capability.maxDelayedSend <= 0) {
        return NextResponse.json(
          {
            error: 'Delayed sending is not available for this account',
            code: 'future_release_unsupported',
          },
          { status: 400 }
        );
      }
      // The window may not outlive the account limit; a shorter server hold
      // still cancels the send instead of rejecting it.
      holdForSeconds = Math.min(validatedData.holdForSeconds, capability.maxDelayedSend);
    }

    const sendResult = await provider.sendMessage(session.accountId, {
      to: validatedData.to,
      cc: validatedData.cc,
      bcc: validatedData.bcc,
      subject: validatedData.subject,
      html: validatedData.html,
      identityId: validatedData.identityId,
      inReplyTo: validatedData.inReplyTo,
      references: validatedData.references,
      requestReadReceipt: validatedData.requestReadReceipt,
      attachments: toOutgoingAttachments(validatedData.attachments),
      ...(scheduledAt ? { holdUntil: scheduledAt } : {}),
      ...(holdForSeconds !== undefined ? { holdForSeconds } : {}),
    });
    const messageId = typeof sendResult === 'string' ? sendResult : sendResult.messageId;
    const submissionId = typeof sendResult === 'string' ? undefined : sendResult.submissionId;
    const sentFolderMoveFailed =
      typeof sendResult !== 'string' && sendResult.sentFolderMoveFailed === true;

    if (validatedData.draftId) {
      try {
        await provider.deleteDraft(session.accountId, validatedData.draftId);
      } catch (error) {
        logger.error('Failed to delete draft after sending:', error);
      }
    }

    if (scheduledAt) {
      logger.info(`Scheduled message ${messageId} for ${scheduledAt}`);
      return NextResponse.json({
        success: true,
        messageId,
        scheduled: true,
        sendAt: scheduledAt,
        ...(submissionId ? { submissionId } : {}),
        ...(sentFolderMoveFailed ? { sentFolderMoveFailed: true } : {}),
      });
    }

    const undoHoldApplied = Boolean(holdForSeconds !== undefined && submissionId);
    return NextResponse.json({
      success: true,
      messageId,
      ...(undoHoldApplied
        ? { undoHoldApplied: true, submissionId, holdForSeconds }
        : {}),
      ...(sentFolderMoveFailed ? { sentFolderMoveFailed: true } : {}),
    });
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
    if (error instanceof DelayedSendError) {
      const code =
        error.code === 'capability-missing'
          ? 'submission_capability_missing'
          : error.code === 'future-release-unsupported'
            ? 'future_release_unsupported'
            : 'delay_exceeds_maximum';
      return NextResponse.json(
        {
          error: error.message,
          code,
          ...(error.maxDelayedSend > 0 ? { maxDelayedSend: error.maxDelayedSend } : {}),
        },
        { status: 400 }
      );
    }
    if (error instanceof AttachmentLimitError) {
      return NextResponse.json({ error: 'Invalid input', message: error.message }, { status: 400 });
    }
    if (error instanceof AttachmentReferenceError) {
      return NextResponse.json({ error: 'Invalid input', message: error.message }, { status: 400 });
    }
    if (error instanceof SendUnknownError) {
      logger.error('Send outcome unknown:', error);
      return NextResponse.json(
        {
          error: 'Send outcome is unknown; check Sent before retrying',
          code: 'send_outcome_unknown',
        },
        { status: 502 }
      );
    }
    logger.error('Send message error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
