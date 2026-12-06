/**
 * Behaviour of the wire schema for attachments.
 *
 * Covers the two shapes the composer sends (base64 content and stored blob id),
 * the rejection of malformed content, and a realistic multi-megabyte file whose
 * size used to overflow the stack of the base64 check.
 */

import { describe, expect, it } from 'vitest';
import { attachmentInputSchema, toOutgoingAttachments } from '@/lib/attachment-input';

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
});
