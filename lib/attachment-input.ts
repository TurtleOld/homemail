/**
 * Wire shape of the attachments the composer sends to the draft and send APIs.
 *
 * A file picked in this session travels as base64 `data`; an attachment restored
 * from a saved draft travels as the server-side `blobId` instead, so its content
 * is never shipped to the browser and back. Both routes share this schema so a
 * payload the draft accepts cannot be rejected by send, or the other way round.
 */

import { z } from 'zod';
import type { OutgoingAttachment } from '@/lib/types';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_ATTACHMENT_TOTAL_BYTES,
  MAX_INLINE_IMAGE_BYTES,
} from '@/lib/mail-request-limits';
import { isAllowedInlineImageMime, isSafeInlineContentId } from '@/lib/inline-images';

/**
 * Checks that a string is padded standard base64, without recursing over it.
 *
 * A pattern anchored over a multi-megabyte attachment recurses once per
 * repetition and overflows the stack, so the check walks the string instead.
 *
 * Args:
 *   value: Attachment content as the composer sent it.
 *
 * Returns:
 *   True for padded standard base64; empty content counts as valid.
 */
export function isBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;

  const paddingStart = value.indexOf('=');
  const contentEnd = paddingStart === -1 ? value.length : paddingStart;
  if (value.length - contentEnd > 2) return false;

  for (let index = 0; index < contentEnd; index += 1) {
    const char = value.charCodeAt(index);
    const isAlphanumeric =
      (char >= 65 && char <= 90) || // A-Z
      (char >= 97 && char <= 122) || // a-z
      (char >= 48 && char <= 57); // 0-9
    const isSymbol = char === 43 || char === 47; // '+' '/'
    if (!isAlphanumeric && !isSymbol) return false;
  }

  for (let index = contentEnd; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 61) return false; // '='
  }

  return true;
}

/**
 * Returns the number of bytes a base64 string decodes to.
 *
 * Args:
 *   value: Padded base64 content.
 *
 * Returns:
 *   The decoded size, which the padding rounds down.
 */
export function decodedBase64Size(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

/** Fields shared by both attachment shapes. */
const attachmentFile = {
  filename: z.string().min(1).max(255),
  mime: z.string().min(1).max(100),
  disposition: z.enum(['attachment', 'inline']).optional(),
  contentId: z
    .string()
    .min(1)
    .max(255)
    .refine(isSafeInlineContentId, { message: 'Invalid contentId' })
    .optional(),
};

function validateInlineAttachment(
  attachment: { disposition?: 'attachment' | 'inline'; contentId?: string; mime: string },
  context: z.RefinementCtx
): void {
  if (attachment.disposition !== 'inline') return;
  if (!attachment.contentId?.trim()) {
    context.addIssue({
      code: 'custom',
      path: ['contentId'],
      message: 'Inline attachment requires a contentId',
    });
  }
  if (!isAllowedInlineImageMime(attachment.mime)) {
    context.addIssue({
      code: 'custom',
      path: ['mime'],
      message: 'Inline attachment must be an allowed image type',
    });
  }
}

export const attachmentInputSchema = z.union([
  z
    .object({
      ...attachmentFile,
      data: z
        .string()
        .refine(isBase64, {
          message: 'Attachment content must be base64',
        })
        .refine((value) => decodedBase64Size(value) <= MAX_ATTACHMENT_BYTES, {
          message: `Attachment content must be at most ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MiB`,
        }),
    })
    .superRefine((attachment, context) => {
      validateInlineAttachment(attachment, context);
      if (
        attachment.disposition === 'inline' &&
        decodedBase64Size(attachment.data) > MAX_INLINE_IMAGE_BYTES
      ) {
        context.addIssue({
          code: 'custom',
          path: ['data'],
          message: `Inline image must be at most ${MAX_INLINE_IMAGE_BYTES / (1024 * 1024)} MiB`,
        });
      }
    }),
  z
    .object({
      ...attachmentFile,
      blobId: z.string().min(1).max(255),
    })
    .superRefine(validateInlineAttachment),
]);

/**
 * Attachments of one outgoing message, bounded by count and total content.
 *
 * The routes share this list so a payload the draft accepts cannot be rejected
 * by send, or the other way round.
 */
export const attachmentListSchema = z
  .array(attachmentInputSchema)
  .max(MAX_ATTACHMENT_COUNT)
  .refine(
    (attachments) =>
      attachments.reduce(
        (total, attachment) =>
          total + ('data' in attachment ? decodedBase64Size(attachment.data) : 0),
        0
      ) <= MAX_ATTACHMENT_TOTAL_BYTES,
    { message: `Attachments must total ${MAX_ATTACHMENT_TOTAL_BYTES / (1024 * 1024)} MiB or less` }
  );

export type AttachmentInputPayload = z.infer<typeof attachmentInputSchema>;

/**
 * Decodes wire attachments into the shape a mail provider stores.
 *
 * Args:
 *   attachments: Attachments of the request, if it carried any.
 *
 * Returns:
 *   The attachments with decoded content, or undefined when nothing is attached.
 */
export function toOutgoingAttachments(
  attachments: AttachmentInputPayload[] | undefined
): OutgoingAttachment[] | undefined {
  return attachments?.map((attachment) => {
    const meta = {
      ...(attachment.disposition ? { disposition: attachment.disposition } : {}),
      ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
    };
    return 'blobId' in attachment
      ? {
          filename: attachment.filename,
          mime: attachment.mime,
          blobId: attachment.blobId,
          ...meta,
        }
      : {
          filename: attachment.filename,
          mime: attachment.mime,
          data: Buffer.from(attachment.data, 'base64'),
          ...meta,
        };
  });
}
