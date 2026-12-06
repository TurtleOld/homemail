/**
 * Attachment plumbing shared by the composer and the draft API.
 *
 * A draft is replaced on every save (its body is immutable over JMAP), so the
 * composer cannot keep its own idea of where the content lives: it restores
 * attachments from the reopened draft, sends references back on save and send,
 * and adopts the references each save reports. This module holds those
 * conversions so they are testable apart from the editor.
 */

import type { Attachment, DraftAttachment } from '@/lib/types';

/** An attachment row of the composer, identified for React keys and edits. */
export type IdentifiedAttachment = DraftAttachment & { id: string };

/**
 * Rebuilds the composer's attachment list from a reopened draft message.
 *
 * Inline parts carry body images rather than user attachments, so they stay
 * out of the attachment list; everything else is addressed by its blob id
 * (RFC 8621) and never travels back to the client as content.
 *
 * Args:
 *   attachments: Attachments of the stored draft message.
 *
 * Returns:
 *   The attachments to show in the composer, in message order.
 */
export function draftAttachmentsFromMessage(
  attachments: Attachment[] | undefined
): DraftAttachment[] {
  return (attachments ?? [])
    .filter((attachment) => attachment.disposition !== 'inline')
    .map((attachment) => ({
      filename: attachment.filename,
      mime: attachment.mime,
      size: attachment.size,
      blobId: attachment.id,
    }));
}

/**
 * Shapes composer attachments for the draft save and send APIs.
 *
 * A restored attachment travels as its blob id, so it is neither uploaded nor
 * re-downloaded again; a file picked in this session travels as base64 content.
 *
 * Args:
 *   attachments: Attachments held by the composer.
 *
 * Returns:
 *   The attachments to send, or undefined when nothing is attached.
 */
export function draftAttachmentPayload(
  attachments: DraftAttachment[]
): DraftAttachment[] | undefined {
  if (attachments.length === 0) return undefined;
  return attachments.map(({ filename, mime, size, blobId, data }) =>
    blobId ? { filename, mime, size, blobId } : { filename, mime, size, data }
  );
}

/**
 * Adopts the attachment references reported by a save.
 *
 * Every save replaces the draft, so the references of the replaced draft stop
 * working: without this swap the next save or send would address a draft that
 * no longer exists. The response lines up with the attachments that were sent,
 * so the references are bound through those rows and applied to the rows still
 * present; files added or removed while the request ran are left untouched.
 *
 * Args:
 *   attachments: Attachments the composer holds now.
 *   sent: The snapshot that was sent, in the order the response describes.
 *   saved: Attachment references reported by the save.
 *
 * Returns:
 *   The composer attachments addressed by the saved references.
 */
export function applySavedAttachments<T extends IdentifiedAttachment>(
  attachments: T[],
  sent: T[],
  saved: DraftAttachment[]
): T[] {
  if (saved.length !== sent.length) return attachments;

  const references = new Map<string, string>();
  sent.forEach((row, index) => {
    const blobId = saved[index]?.blobId;
    if (blobId) references.set(row.id, blobId);
  });

  return attachments.map((attachment) => {
    const blobId = references.get(attachment.id);
    return blobId ? { ...attachment, blobId, data: undefined } : attachment;
  });
}

/**
 * Rebuilds the attachment list of a tab that was reopened while its save ran.
 *
 * Such a tab came back from the snapshot taken before the save, so its rows lack
 * a file added before the tab was left and may still show one removed since. The
 * saved revision is the base — its rows carry the references the server now
 * holds — and only the edits made after the reopening are layered on top.
 *
 * Args:
 *   confirmed: Rows of the revision the save stored.
 *   reopened: Rows the tab showed when it was reopened, before any edit.
 *   current: Rows the composer holds now.
 *
 * Returns:
 *   The confirmed rows, with files added after the reopening appended and rows
 *   the user removed there dropped.
 */
export function mergeReopenedAttachments<T extends IdentifiedAttachment>(
  confirmed: T[],
  reopened: T[],
  current: T[]
): T[] {
  const reopenedIds = new Set(reopened.map((row) => row.id));
  const currentIds = new Set(current.map((row) => row.id));

  const removed = new Set(reopened.filter((row) => !currentIds.has(row.id)).map((row) => row.id));
  const added = current.filter((row) => !reopenedIds.has(row.id));

  return [...confirmed.filter((row) => !removed.has(row.id)), ...added];
}
