import type { MailProvider } from '@/providers/mail-provider';
import { decodedBase64Size, type AttachmentInputPayload } from '@/lib/attachment-input';
import {
  AttachmentLimitError,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES,
  MAX_INLINE_IMAGE_BYTES,
} from '@/lib/mail-request-limits';

/**
 * Raised when a restored attachment does not point at an attachment of the draft.
 */
export class AttachmentReferenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentReferenceError';
  }
}

/**
 * Measures the attachments of a message against the limits it may carry.
 *
 * Content the request carries is counted from the payload, while an attachment
 * that only references a stored blob is measured on the server: the request
 * cannot tell how large it is.
 *
 * Args:
 *   provider: Mail provider owning the draft.
 *   accountId: Account that holds the draft.
 *   attachments: Attachments of the message.
 *   draftId: Saved draft the attachments were restored from, if any.
 *
 * Raises:
 *   AttachmentLimitError: One attachment or the total exceeds the limits.
 *   AttachmentReferenceError: A referenced blob is not an attachment of the draft.
 */
export async function assertAttachmentLimits(
  provider: MailProvider,
  accountId: string,
  attachments: AttachmentInputPayload[] | undefined,
  draftId: string | undefined
): Promise<void> {
  if (!attachments || attachments.length === 0) return;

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
      throw new AttachmentReferenceError(
        `Attachment ${attachment.filename} could not be read from the draft`
      );
    }

    const maxBytes =
      attachment.disposition === 'inline' ? MAX_INLINE_IMAGE_BYTES : MAX_ATTACHMENT_BYTES;
    if (stored.size > maxBytes) {
      throw new AttachmentLimitError(
        `Attachment ${attachment.filename} is larger than ${maxBytes / (1024 * 1024)} MiB`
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
