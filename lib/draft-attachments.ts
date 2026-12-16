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
 * Inline parts travel with their content id so the composer can render them
 * and refer to them again; everything is addressed by its blob id (RFC 8621)
 * and never travels back to the client as content.
 *
 * Args:
 *   attachments: Attachments of the stored draft message.
 *
 * Returns:
 *   The attachments to restore in the composer, in message order.
 */
export function draftAttachmentsFromMessage(
  attachments: Attachment[] | undefined
): DraftAttachment[] {
  return (attachments ?? []).map((attachment) => ({
    filename: attachment.filename,
    mime: attachment.mime,
    size: attachment.size,
    blobId: attachment.id,
    ...(attachment.disposition === 'inline'
      ? {
          disposition: 'inline' as const,
          ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
        }
      : {}),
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
  return attachments.map(({ filename, mime, size, blobId, data, disposition, contentId }) => {
    const meta = {
      ...(disposition ? { disposition } : {}),
      ...(contentId ? { contentId } : {}),
    };
    return blobId
      ? { filename, mime, size, blobId, ...meta }
      : { filename, mime, size, data, ...meta };
  });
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
function normalizedContentId(value: string): string {
  let trimmed = value.trim();
  if (trimmed.startsWith('<')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('>')) trimmed = trimmed.slice(0, -1);
  return trimmed.toLowerCase();
}

function isInlineAttachment(attachment: DraftAttachment): boolean {
  return attachment.disposition === 'inline';
}

/**
 * Pairs sent attachment rows with the references a save reported.
 *
 * The saved body structure groups related inline parts and regular attachments
 * apart, so each group is paired in its own order, inline parts by content id.
 *
 * Args:
 *   sent: Attachment snapshot addressed by the save.
 *   saved: Attachment references reported by the save.
 *
 * Returns:
 *   Row id to saved reference; empty when the report does not match the sent set.
 */
export function pairSavedAttachments<T extends IdentifiedAttachment>(
  sent: T[],
  saved: DraftAttachment[]
): Map<string, DraftAttachment> {
  const references = new Map<string, DraftAttachment>();
  if (saved.length !== sent.length) return references;

  const sentInline = sent.filter((row) => isInlineAttachment(row));
  const sentRegular = sent.filter((row) => !isInlineAttachment(row));
  const savedInline = saved.filter((item) => isInlineAttachment(item));
  const savedRegular = saved.filter((item) => !isInlineAttachment(item));
  if (savedInline.length !== sentInline.length || savedRegular.length !== sentRegular.length) {
    return references;
  }

  const pairGroup = (rows: T[], savedItems: DraftAttachment[], byContentId: boolean) => {
    const used = new Set<string>();
    for (const savedItem of savedItems) {
      const row =
        (byContentId && savedItem.contentId
          ? rows.find(
              (candidate) =>
                !used.has(candidate.id) &&
                candidate.contentId !== undefined &&
                normalizedContentId(candidate.contentId) ===
                  normalizedContentId(savedItem.contentId!)
            )
          : undefined) ?? rows.find((candidate) => !used.has(candidate.id));
      if (!row) continue;
      used.add(row.id);
      references.set(row.id, savedItem);
    }
  };
  pairGroup(sentInline, savedInline, true);
  pairGroup(sentRegular, savedRegular, false);
  return references;
}

export function applySavedAttachments<T extends IdentifiedAttachment>(
  attachments: T[],
  sent: T[],
  saved: DraftAttachment[]
): T[] {
  const references = pairSavedAttachments(sent, saved);
  if (references.size === 0) return attachments;

  return attachments.map((attachment) => {
    const savedItem = references.get(attachment.id);
    if (!savedItem?.blobId) return attachment;
    return {
      ...attachment,
      blobId: savedItem.blobId,
      data: undefined,
      ...(isInlineAttachment(attachment)
        ? {
            ...(savedItem.contentId ? { contentId: savedItem.contentId } : {}),
            ...(savedItem.previewSrc ? { previewSrc: savedItem.previewSrc } : {}),
          }
        : {}),
    };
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
