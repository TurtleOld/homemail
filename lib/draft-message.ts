import { draftAttachmentsFromMessage } from '@/lib/draft-attachments';
import type { Draft, MessageDetail, MessageListItem } from '@/lib/types';

/**
 * Converts a stored draft message into the composer draft shape.
 *
 * Args:
 *   messageDetail: Draft message returned by the message API.
 *
 * Returns:
 *   The draft to open in the composer, including the sender address stored on
 *   the message so the editor can match it to a server identity.
 */
export function draftFromMessageDetail(messageDetail: MessageDetail): Draft {
  return {
    id: messageDetail.id,
    from: messageDetail.from,
    to: messageDetail.to.map((to) => to.email),
    cc: messageDetail.cc?.map((cc) => cc.email),
    bcc: messageDetail.bcc?.map((bcc) => bcc.email),
    subject: messageDetail.subject,
    html:
      messageDetail.body.html || messageDetail.body.text?.replace(/\n/g, '<br>') || '',
    attachments: draftAttachmentsFromMessage(messageDetail.attachments),
    ...(messageDetail.inReplyTo ? { inReplyTo: messageDetail.inReplyTo } : {}),
    ...(messageDetail.references?.length ? { references: messageDetail.references } : {}),
  };
}

type DraftCandidate = Pick<MessageListItem, 'isDraft' | 'flags'> & {
  keywords?: Record<string, boolean>;
} | Pick<MessageDetail, 'isDraft' | 'flags'> & {
  keywords?: Record<string, boolean>;
};

/**
 * Tells whether a message is still an editable draft.
 *
 * The folder a message is listed in does not prove it is a draft: a sent
 * message left in the Drafts folder has lost its `$draft` keyword and must be
 * read instead of reopened in the composer.
 *
 * Args:
 *   message: Message carrying the draft state reported by the provider.
 *
 * Returns:
 *   True only when the message is marked as a draft.
 */
export function isDraftMessage(
  message: DraftCandidate | null | undefined
): boolean {
  if (!message) return false;
  if (typeof message.isDraft === 'boolean') return message.isDraft;
  const flag = (message.flags as { isDraft?: unknown } | undefined)?.isDraft;
  if (typeof flag === 'boolean') return flag;
  return message.keywords?.['$draft'] === true;
}
