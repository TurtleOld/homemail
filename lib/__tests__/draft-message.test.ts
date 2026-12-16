/**
 * Mapping a stored draft message back into the composer draft shape.
 */

import { describe, expect, it } from 'vitest';
import { draftFromMessageDetail } from '@/lib/draft-message';
import type { MessageDetail } from '@/lib/types';

function messageDetail(overrides: Partial<MessageDetail> = {}): MessageDetail {
  return {
    id: 'draft-1',
    from: { email: 'alias@example.test', name: 'Alias Name' },
    to: [{ email: 'recipient@example.test' }],
    cc: [{ email: 'copy@example.test' }],
    bcc: [{ email: 'hidden@example.test' }],
    subject: 'Draft subject',
    date: new Date('2026-01-01T10:00:00Z'),
    body: { html: '<p>Draft body</p>' },
    attachments: [
      {
        id: 'blob-1',
        filename: 'report.pdf',
        mime: 'application/pdf',
        size: 9,
        disposition: 'attachment',
      },
    ],
    flags: { unread: false, starred: false, important: false, hasAttachments: true },
    ...overrides,
  };
}

describe('draftFromMessageDetail', () => {
  it('keeps the From address and attachments of the stored draft', () => {
    const draft = draftFromMessageDetail(messageDetail());

    expect(draft).toEqual({
      id: 'draft-1',
      from: { email: 'alias@example.test', name: 'Alias Name' },
      to: ['recipient@example.test'],
      cc: ['copy@example.test'],
      bcc: ['hidden@example.test'],
      subject: 'Draft subject',
      html: '<p>Draft body</p>',
      attachments: [
        {
          filename: 'report.pdf',
          mime: 'application/pdf',
          size: 9,
          blobId: 'blob-1',
        },
      ],
    });
  });

  it('falls back to text body when the draft has no HTML part', () => {
    const draft = draftFromMessageDetail(
      messageDetail({ body: { text: 'line one\nline two' } })
    );

    expect(draft.html).toBe('line one<br>line two');
  });
});
