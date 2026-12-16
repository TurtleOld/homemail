import { draftAttachmentsFromMessage } from '@/lib/draft-attachments';
import type { Draft, MessageDetail } from '@/lib/types';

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
  };
}
