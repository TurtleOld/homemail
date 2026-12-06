/**
 * Behaviour of the draft attachment helpers shared by the composer.
 *
 * Covers restoring attachments from a reopened draft, shaping them for the save
 * and send APIs, and adopting the references a save reports.
 */

import { describe, expect, it } from 'vitest';
import {
  applySavedAttachments,
  draftAttachmentPayload,
  draftAttachmentsFromMessage,
  mergeReopenedAttachments,
} from '@/lib/draft-attachments';

describe('draftAttachmentsFromMessage', () => {
  it('restores a saved attachment of a reopened draft by its blob id', () => {
    const restored = draftAttachmentsFromMessage([
      {
        id: 'blob-report',
        filename: 'report.pdf',
        mime: 'application/pdf',
        size: 9,
        disposition: 'attachment',
      },
    ]);

    expect(restored).toEqual([
      { filename: 'report.pdf', mime: 'application/pdf', size: 9, blobId: 'blob-report' },
    ]);
  });

  it('leaves inline parts out of the attachment list', () => {
    const restored = draftAttachmentsFromMessage([
      {
        id: 'blob-logo',
        filename: 'logo.png',
        mime: 'image/png',
        size: 4,
        contentId: 'logo',
        disposition: 'inline',
      },
    ]);

    expect(restored).toEqual([]);
  });
});

describe('draftAttachmentPayload', () => {
  it('sends a restored attachment as its blob id so it is not uploaded twice', () => {
    expect(
      draftAttachmentPayload([
        { filename: 'report.pdf', mime: 'application/pdf', size: 9, blobId: 'blob-report' },
      ])
    ).toEqual([
      { filename: 'report.pdf', mime: 'application/pdf', size: 9, blobId: 'blob-report' },
    ]);
  });

  it('sends a newly picked file as its base64 content', () => {
    expect(
      draftAttachmentPayload([
        { filename: 'report.pdf', mime: 'application/pdf', size: 9, data: 'cGRmLWJ5dGVz' },
      ])
    ).toEqual([{ filename: 'report.pdf', mime: 'application/pdf', size: 9, data: 'cGRmLWJ5dGVz' }]);
  });

  it('omits the attachment list when nothing is attached', () => {
    expect(draftAttachmentPayload([])).toBeUndefined();
  });
});

describe('applySavedAttachments', () => {
  const row = (id: string, blobId?: string) => ({
    id,
    filename: 'report.pdf',
    mime: 'application/pdf',
    size: 9,
    data: blobId ? undefined : 'cGRmLWJ5dGVz',
    blobId,
  });

  it('points the composer at the draft that now holds the content', () => {
    const sent = [row('file-1')];
    const applied = applySavedAttachments(sent, sent, [
      { filename: 'report.pdf', mime: 'application/pdf', size: 9, blobId: 'blob-b' },
    ]);

    expect(applied).toEqual([
      {
        id: 'file-1',
        filename: 'report.pdf',
        mime: 'application/pdf',
        size: 9,
        data: undefined,
        blobId: 'blob-b',
      },
    ]);
  });

  it('binds the response through the rows that were sent, not their position', () => {
    // The user removed the first file while the request was running.
    const sent = [row('file-1'), row('file-2')];
    const current = [row('file-2')];

    const applied = applySavedAttachments(current, sent, [
      { filename: 'report.pdf', mime: 'application/pdf', size: 9, blobId: 'blob-1' },
      { filename: 'notes.txt', mime: 'text/plain', size: 4, blobId: 'blob-2' },
    ]);

    expect(applied).toEqual([
      {
        id: 'file-2',
        filename: 'report.pdf',
        mime: 'application/pdf',
        size: 9,
        data: undefined,
        blobId: 'blob-2',
      },
    ]);
  });

  it('keeps a file that was attached while the request was running', () => {
    const sent = [row('file-1')];
    const current = [row('file-1'), row('file-2')];

    const applied = applySavedAttachments(current, sent, [
      { filename: 'report.pdf', mime: 'application/pdf', size: 9, blobId: 'blob-1' },
    ]);

    expect(applied[1]).toEqual(row('file-2'));
  });

  it('leaves the composer state alone when the save reports other attachments', () => {
    const attachments = [row('file-1')];

    expect(applySavedAttachments(attachments, attachments, [])).toBe(attachments);
  });
});

describe('mergeReopenedAttachments', () => {
  const restored = (id: string, blobId: string) => ({
    id,
    clientId: id,
    filename: 'report.pdf',
    mime: 'application/pdf',
    size: 9,
    blobId,
  });
  const picked = (id: string, filename: string) => ({
    id,
    clientId: id,
    filename,
    mime: 'text/plain',
    size: 5,
    data: 'aGVsbG8=',
  });

  it('takes the saved revision when the reopened tab was not edited', () => {
    const confirmed = [restored('row-1', 'blob-2')];

    // The reopened tab was rebuilt from the pre-save snapshot.
    expect(
      mergeReopenedAttachments(
        confirmed,
        [restored('row-1', 'blob-1')],
        [restored('row-1', 'blob-1')]
      )
    ).toEqual(confirmed);
  });

  it('keeps a file picked after the tab was reopened', () => {
    const reopened = [restored('row-1', 'blob-1')];
    const current = [...reopened, picked('row-2', 'new.txt')];

    expect(mergeReopenedAttachments([restored('row-1', 'blob-2')], reopened, current)).toEqual([
      restored('row-1', 'blob-2'),
      picked('row-2', 'new.txt'),
    ]);
  });

  it('drops a row the user removed after the tab was reopened', () => {
    const reopened = [restored('row-1', 'blob-1'), restored('row-2', 'blob-9')];

    expect(
      mergeReopenedAttachments(
        [restored('row-1', 'blob-2'), restored('row-2', 'blob-8')],
        reopened,
        [reopened[0]!]
      )
    ).toEqual([restored('row-1', 'blob-2')]);
  });

  it('brings back a row the reopened snapshot lacked', () => {
    // A file picked before the tab was left is in the save, not in the snapshot.
    expect(
      mergeReopenedAttachments(
        [restored('row-1', 'blob-2'), picked('row-2', 'new.txt')],
        [restored('row-1', 'blob-1')],
        [restored('row-1', 'blob-1')]
      )
    ).toEqual([restored('row-1', 'blob-2'), picked('row-2', 'new.txt')]);
  });
});
