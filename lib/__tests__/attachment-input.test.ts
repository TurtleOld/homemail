/**
 * Behaviour of the wire schema for attachments.
 *
 * Covers the two shapes the composer sends (base64 content and stored blob id),
 * the rejection of malformed content, a multi-megabyte file, and the size and
 * count bounds one message may carry.
 */

import { describe, expect, it } from 'vitest';
import { attachmentInputSchema, attachmentListSchema, toOutgoingAttachments } from '@/lib/attachment-input';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_ATTACHMENT_TOTAL_BYTES,
  MAX_INLINE_IMAGE_BYTES,
} from '@/lib/mail-request-limits';

function parse(data: string) {
  return attachmentInputSchema.safeParse({
    filename: 'report.pdf',
    mime: 'application/pdf',
    data,
  });
}

describe('attachmentInputSchema', () => {
  it('accepts the base64 content of a 5 MiB file', () => {
    const content = Buffer.alloc(5 * 1024 * 1024, 0x41).toString('base64');

    expect(parse(content).success).toBe(true);
  });

  it('accepts empty content, which is what an empty file produces', () => {
    expect(parse('').success).toBe(true);
  });

  it('rejects content with characters outside the base64 alphabet', () => {
    expect(parse('not base64!').success).toBe(false);
  });

  it('rejects content whose length is not a multiple of four', () => {
    expect(parse('cGRmLWJ5dGVz').success).toBe(true);
    expect(parse('cGRmLWJ5dGV').success).toBe(false);
  });

  it('rejects padding that is not at the end of the content', () => {
    expect(parse('cGRm=WJ5dGVz').success).toBe(false);
  });

  it('decodes content back to the same bytes', () => {
    const bytes = Buffer.from([0x00, 0xff, 0x10, 0x7f]);

    expect(
      toOutgoingAttachments([
        { filename: 'report.pdf', mime: 'application/pdf', data: bytes.toString('base64') },
      ])
    ).toEqual([{ filename: 'report.pdf', mime: 'application/pdf', data: bytes }]);
  });

  it('accepts an inline image with its content id on both wire shapes', () => {
    expect(
      attachmentInputSchema.safeParse({
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline@homemail',
        data: 'cG5n',
      }).success
    ).toBe(true);
    expect(
      attachmentInputSchema.safeParse({
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline@homemail',
        blobId: 'blob-inline',
      }).success
    ).toBe(true);
  });

  it('rejects content ids with characters that can break markup', () => {
    for (const contentId of ['a"b@homemail', "a'b@homemail", 'a>b@homemail', 'a<b@homemail', 'a b@homemail']) {
      expect(
        attachmentInputSchema.safeParse({
          filename: 'inline.png',
          mime: 'image/png',
          disposition: 'inline',
          contentId,
          data: 'cG5n',
        }).success,
        `contentId ${JSON.stringify(contentId)} should be rejected`
      ).toBe(false);
    }
    expect(
      attachmentInputSchema.safeParse({
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline+tag@homemail',
        data: 'cG5n',
      }).success
    ).toBe(true);
  });

  it('rejects an unknown disposition', () => {
    expect(
      attachmentInputSchema.safeParse({
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'something',
        data: 'cG5n',
      }).success
    ).toBe(false);
  });

  it('requires an inline attachment to carry a content id and an image MIME', () => {
    expect(
      attachmentInputSchema.safeParse({
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        data: 'cG5n',
      }).success
    ).toBe(false);
    expect(
      attachmentInputSchema.safeParse({
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: '   ',
        data: 'cG5n',
      }).success
    ).toBe(false);
    expect(
      attachmentInputSchema.safeParse({
        filename: 'inline.svg',
        mime: 'image/svg+xml',
        disposition: 'inline',
        contentId: 'inline@homemail',
        data: 'cG5n',
      }).success
    ).toBe(false);
    expect(
      attachmentInputSchema.safeParse({
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline@homemail',
        blobId: 'blob-inline',
      }).success
    ).toBe(true);
  });

  it('rejects an inline image above the shared inline image size limit', () => {
    const exactLimit = Buffer.alloc(MAX_INLINE_IMAGE_BYTES, 0x41).toString('base64');
    const overLimit = Buffer.alloc(MAX_INLINE_IMAGE_BYTES + 1, 0x41).toString('base64');

    expect(
      attachmentInputSchema.safeParse({
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline@homemail',
        data: exactLimit,
      }).success
    ).toBe(true);
    expect(
      attachmentInputSchema.safeParse({
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline@homemail',
        data: overLimit,
      }).success
    ).toBe(false);
  });

  it('forwards disposition and content id to the provider', () => {
    const bytes = Buffer.from('png-bytes');

    expect(
      toOutgoingAttachments([
        {
          filename: 'inline.png',
          mime: 'image/png',
          disposition: 'inline',
          contentId: 'inline@homemail',
          data: bytes.toString('base64'),
        },
        {
          filename: 'restored.png',
          mime: 'image/png',
          disposition: 'inline',
          contentId: 'restored@homemail',
          blobId: 'blob-restored',
        },
      ])
    ).toEqual([
      {
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline@homemail',
        data: bytes,
      },
      {
        filename: 'restored.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'restored@homemail',
        blobId: 'blob-restored',
      },
    ]);
  });
});

describe('attachmentListSchema', () => {
  function attachment(index: number, bytes: number) {
    return {
      filename: `file-${index}.pdf`,
      mime: 'application/pdf',
      data: Buffer.alloc(bytes, 0x41).toString('base64'),
    };
  }

  it('accepts a message at the attachment count limit', () => {
    const attachments = Array.from({ length: MAX_ATTACHMENT_COUNT }, (_, index) =>
      attachment(index, 16)
    );

    expect(attachmentListSchema.safeParse(attachments).success).toBe(true);
  });

  it('rejects a message above the attachment count limit', () => {
    const attachments = Array.from({ length: MAX_ATTACHMENT_COUNT + 1 }, (_, index) =>
      attachment(index, 16)
    );

    expect(attachmentListSchema.safeParse(attachments).success).toBe(false);
  });

  it('rejects content above the per-attachment size limit', () => {
    expect(attachmentListSchema.safeParse([attachment(0, MAX_ATTACHMENT_BYTES)]).success).toBe(
      true
    );
    expect(attachmentListSchema.safeParse([attachment(0, MAX_ATTACHMENT_BYTES + 1)]).success).toBe(
      false
    );
  });

  it('rejects attachments whose content totals more than the message limit', () => {
    const half = Math.floor(MAX_ATTACHMENT_TOTAL_BYTES / 2);

    expect(attachmentListSchema.safeParse([attachment(0, half), attachment(1, half)]).success).toBe(
      true
    );
    expect(
      attachmentListSchema.safeParse([attachment(0, half), attachment(1, half + 1)]).success
    ).toBe(false);
  });

  it('counts a restored attachment by its reference, not by content it does not carry', () => {
    const attachments = [
      { filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-report' },
      attachment(0, 1024),
    ];

    expect(attachmentListSchema.safeParse(attachments).success).toBe(true);
  });
});
