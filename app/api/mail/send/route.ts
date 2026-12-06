import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { writeStorage, encryptData, decryptData } from '@/lib/storage';
import { updateScheduledMessages } from '@/lib/scheduled-messages';
import { validateEmailList, sanitizeEmail } from '@/lib/email-validator';
import { attachmentInputSchema, toOutgoingAttachments, type AttachmentInputPayload } from '@/lib/attachment-input';
import { SecurityLogger } from '@/lib/security-logger';
import type { DeliveryTracking } from '@/lib/types';
import type { ScheduledMessage } from '@/lib/scheduled-messages';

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

  for (const attachment of attachments) {
    if (!('blobId' in attachment)) {
      resolved.push({ filename: attachment.filename, mime: attachment.mime, data: attachment.data });
      continue;
    }

    const stored = draftId
      ? await provider.getAttachment(accountId, draftId, attachment.blobId)
      : null;
    if (!stored) {
      throw new Error(`Attachment ${attachment.filename} could not be read from the draft`);
    }
    resolved.push({
      filename: attachment.filename,
      mime: attachment.mime,
      data: stored.data.toString('base64'),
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
  attachments: z.array(attachmentInputSchema).optional(),
  requestReadReceipt: z.boolean().optional(),
  inReplyTo: z.string().max(1000).optional(),
  references: z.array(z.string().max(1000)).max(100).optional(),
});

export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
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

    if (validatedData.scheduledSend?.enabled) {
      const sendAt = new Date(validatedData.scheduledSend.sendAt);
      if (sendAt.getTime() <= Date.now()) {
        return NextResponse.json({ error: 'Scheduled send time must be in the future' }, { status: 400 });
      }

      // The draft may be replaced or deleted before dispatch, and a part blob id
      // only works while its draft exists, so the content is copied now.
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
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    logger.error('Send message error:', error);

    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
