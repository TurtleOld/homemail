import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { writeStorage, encryptData, decryptData } from '@/lib/storage';
import { updateScheduledMessages } from '@/lib/scheduled-messages';
import { validateEmailList, sanitizeEmail } from '@/lib/email-validator';
import {
  attachmentListSchema,
  decodedBase64Size,
  toOutgoingAttachments,
  type AttachmentInputPayload,
} from '@/lib/attachment-input';
import {
  AttachmentLimitError,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES,
} from '@/lib/mail-request-limits';
import { SecurityLogger } from '@/lib/security-logger';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import type { DeliveryTracking } from '@/lib/types';
import type { ScheduledMessage } from '@/lib/scheduled-messages';

/**
 * Measures the attachments of a message against the limits it may carry.
 *
 * Content the request carries is counted from the payload, while an attachment
 * that only references a stored blob is measured on the server: the request
 * cannot tell how large it is.
 *
 * Args:
 *   attachments: Attachments of the outgoing message.
 *   draftId: Saved draft the attachments were restored from, if any.
 *   accountId: Account sending the message.
 *
 * Raises:
 *   AttachmentLimitError: One attachment or the total exceeds the limits.
 */
async function assertAttachmentLimits(
  attachments: AttachmentInputPayload[] | undefined,
  draftId: string | undefined,
  accountId: string
): Promise<void> {
  if (!attachments || attachments.length === 0) return;

  const provider = getMailProviderForAccount(accountId);
  let total = attachments.reduce(
    (sum, attachment) => sum + ('data' in attachment ? decodedBase64Size(attachment.data) : 0),
    0
  );

  for (const attachment of attachments) {
    if (!('blobId' in attachment)) continue;

    const stored = draftId
      ? await provider.getAttachmentStream(accountId, draftId, attachment.blobId)
      : null;
    if (!stored) {
      throw new Error(`Attachment ${attachment.filename} could not be read from the draft`);
    }

    if (stored.size > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentLimitError(
        `Attachment ${attachment.filename} is larger than ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MiB`
      );
    }

    total += stored.size;
  }

  if (total > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw new AttachmentLimitError(
      `Attachments total more than ${MAX_ATTACHMENT_TOTAL_BYTES / (1024 * 1024)} MiB`
    );
  }
}

/**
 * Copies restored draft attachments into the queued message itself.
 *
 * A queued message must not depend on the draft it came from, so the content is
 * read into the queue now instead of referencing a part that may disappear.
 *
 * Args:
 *   attachments: Attachments of the outgoing message.
 *   draftId: Saved draft the attachments were restored from, if any.
 *   accountId: Account sending the message.
 *
 * Returns:
 *   The attachments to queue, with base64 content.
 */
async function resolveScheduledAttachments(
  attachments: AttachmentInputPayload[] | undefined,
  draftId: string | undefined,
  accountId: string
): Promise<ScheduledMessage['attachments']> {
  if (!attachments || attachments.length === 0) return undefined;

  const provider = getMailProviderForAccount(accountId);
  const resolved: NonNullable<ScheduledMessage['attachments']> = [];
  let totalBytes = 0;

  for (const attachment of attachments) {
    let content: Buffer;

    if ('blobId' in attachment) {
      const stored = draftId
        ? await provider.getAttachment(accountId, draftId, attachment.blobId)
        : null;
      if (!stored) {
        throw new Error(`Attachment ${attachment.filename} could not be read from the draft`);
      }
      content = stored.data;
    } else {
      content = Buffer.from(attachment.data, 'base64');
    }

    // The bytes actually read are bounded here, whatever the stored metadata
    // claimed before the content was fetched.
    totalBytes += content.length;
    if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
      throw new AttachmentLimitError(
        `Attachments total more than ${MAX_ATTACHMENT_TOTAL_BYTES / (1024 * 1024)} MiB`
      );
    }

    resolved.push({
      filename: attachment.filename,
      mime: attachment.mime,
      data: content.toString('base64'),
    });
  }

  return resolved;
}

const sendSchema = z.object({
  to: z.array(z.string()).min(1),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  subject: z.string().min(1).max(1000),
  html: z.string().max(10 * 1024 * 1024),
  draftId: z.string().optional(),
  scheduledSend: z.object({
    enabled: z.boolean(),
    sendAt: z.string().datetime(),
  }).optional(),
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

    await assertAttachmentLimits(validatedData.attachments, validatedData.draftId, session.accountId);

    if (validatedData.scheduledSend?.enabled) {
      const sendAt = new Date(validatedData.scheduledSend.sendAt);
      if (sendAt.getTime() <= Date.now()) {
        return NextResponse.json({ error: 'Scheduled send time must be in the future' }, { status: 400 });
      }

      const scheduledAttachments = await resolveScheduledAttachments(
        validatedData.attachments,
        validatedData.draftId,
        session.accountId
      );

      const scheduledMessage = {
        id: `scheduled_${Date.now()}_${Math.random().toString(36).substring(7)}`,
        accountId: session.accountId,
        to: validatedData.to,
        cc: validatedData.cc,
        bcc: validatedData.bcc,
        subject: validatedData.subject,
        // Encrypt HTML body at rest — may contain sensitive email content.
        html: encryptData(validatedData.html),
        attachments: scheduledAttachments,
        sendAt: sendAt.toISOString(),
        draftId: validatedData.draftId,
        inReplyTo: validatedData.inReplyTo,
        references: validatedData.references,
        requestReadReceipt: validatedData.requestReadReceipt,
        createdAt: new Date().toISOString(),
        status: 'pending' as const,
      };

      await updateScheduledMessages((allScheduled) => {
        if (!allScheduled[session.accountId]) {
          allScheduled[session.accountId] = [];
        }
        allScheduled[session.accountId].push(scheduledMessage);
        return allScheduled;
      });

      logger.info(`Scheduled message ${scheduledMessage.id} for ${sendAt.toISOString()}`);

      return NextResponse.json({ success: true, scheduled: true, scheduledId: scheduledMessage.id, sendAt: sendAt.toISOString() });
    }

    const provider = getMailProviderForAccount(session.accountId);

    const messageId = await provider.sendMessage(session.accountId, {
      to: validatedData.to,
      cc: validatedData.cc,
      bcc: validatedData.bcc,
      subject: validatedData.subject,
      html: validatedData.html,
      inReplyTo: validatedData.inReplyTo,
      references: validatedData.references,
      requestReadReceipt: validatedData.requestReadReceipt,
      attachments: toOutgoingAttachments(validatedData.attachments),
    });

    if (validatedData.requestReadReceipt) {
      const tracking: DeliveryTracking = {
        messageId,
        status: 'sent',
        sentAt: new Date(),
        recipients: [
          ...validatedData.to.map((email) => ({ email, status: 'pending' as const })),
          ...(validatedData.cc || []).map((email) => ({ email, status: 'pending' as const })),
          ...(validatedData.bcc || []).map((email) => ({ email, status: 'pending' as const })),
        ],
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      // The server already accepted the message, so a tracking write failure must not
      // fail the request: a false error would prompt the user to send the mail again.
      try {
        await writeStorage(`delivery:${session.accountId}:${messageId}`, tracking);
      } catch (error) {
        logger.error('Failed to save delivery tracking after sending:', error);
      }
    }

    if (validatedData.draftId) {
      try {
        await provider.deleteDraft(session.accountId, validatedData.draftId);
      } catch (error) {
        logger.error('Failed to delete draft after sending:', error);
      }
    }

    return NextResponse.json({ success: true, messageId });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    if (error instanceof AttachmentLimitError) {
      return NextResponse.json({ error: 'Invalid input', message: error.message }, { status: 400 });
    }
    logger.error('Send message error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
