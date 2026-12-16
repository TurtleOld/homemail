/**
 * Mapping a stored draft message back into the composer draft shape and
 * telling drafts apart from sent messages left in the Drafts folder.
 */

import { describe, expect, it } from 'vitest';
import { draftFromMessageDetail, isDraftMessage } from '@/lib/draft-message';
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

  it('keeps threading headers and inline images of a saved reply draft', () => {
    const draft = draftFromMessageDetail(
      messageDetail({
        inReplyTo: 'original@example.test',
        references: ['root@example.test', 'original@example.test'],
        body: { html: '<p><img src="/api/mail/resources/image/token.sig"></p>' },
        attachments: [
          {
            id: 'blob-logo',
            filename: 'logo.png',
            mime: 'image/png',
            size: 12,
            contentId: 'logo@homemail',
            disposition: 'inline',
          },
        ],
      })
    );

    expect(draft).toMatchObject({
      inReplyTo: 'original@example.test',
      references: ['root@example.test', 'original@example.test'],
      attachments: [
        {
          filename: 'logo.png',
          mime: 'image/png',
          size: 12,
          blobId: 'blob-logo',
          contentId: 'logo@homemail',
          disposition: 'inline',
        },
      ],
    });
  });
});

const base = {
  from: { email: 'user@example.test' },
  to: [{ email: 'recipient@example.test' }],
  subject: 'Subject',
  snippet: '',
  date: new Date(),
  size: 10,
  flags: { unread: false, starred: false, important: false, hasAttachments: false },
};

describe('isDraftMessage', () => {
  it('recognises a draft from the isDraft field or the $draft keyword', () => {
    expect(isDraftMessage({ ...base, isDraft: true })).toBe(true);
    expect(isDraftMessage({ ...base, keywords: { $draft: true } })).toBe(true);
  });

  it('treats a message without the draft marker as a sent message', () => {
    expect(isDraftMessage({ ...base, isDraft: false })).toBe(false);
    expect(isDraftMessage({ ...base, keywords: {} })).toBe(false);
    expect(
      isDraftMessage({
        ...base,
        flags: { ...base.flags, isDraft: false } as typeof base.flags,
      })
    ).toBe(false);
  });
});
