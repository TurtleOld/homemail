/**
 * Inline image helpers used by the composer.
 *
 * Covers allowed MIME types, content-id generation, rewriting preview sources
 * back to cid references and restoring preview sources when a draft is reopened.
 */

import { describe, expect, it } from 'vitest';
import {
  annotateInlineImageCids,
  attachInlineImagePreviews,
  createInlineContentId,
  extractInlineImageFilesFromHtml,
  inlineImagePreviewSrc,
  isAllowedInlineImageMime,
  MAX_INLINE_IMAGE_BYTES,
  prepareOutgoingInlineImages,
  preparePastedHtmlInlineImages,
  pruneUnreferencedInlineAttachments,
  refreshInlinePreviewSources,
  resolveInlineImageSources,
  stripUnsafeInlineImageTags,
} from '@/lib/inline-images';
import { attachmentInputSchema } from '@/lib/attachment-input';
import { signImageResourceToken } from '@/lib/protected-message-content';
import type { DraftAttachment } from '@/lib/types';

const environment = {
  SESSION_SECRET: 'test-secret-that-is-longer-than-thirty-two-characters',
};

function protectedSrc(payload: {
  contentId?: string;
  attachmentId?: string;
  messageId?: string;
}): string {
  const token = signImageResourceToken(
    {
      kind: 'cid',
      accountId: 'account-1',
      messageId: payload.messageId ?? 'draft-1',
      attachmentId: payload.attachmentId ?? 'blob-1',
      ...(payload.contentId ? { contentId: payload.contentId } : {}),
    },
    { now: 1_000, environment }
  );
  return `/api/mail/resources/image/${token}`;
}

describe('isAllowedInlineImageMime', () => {
  it('accepts the raster image types the image pipeline validates', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']) {
      expect(isAllowedInlineImageMime(mime)).toBe(true);
    }
    expect(isAllowedInlineImageMime('IMAGE/PNG')).toBe(true);
  });

  it('refuses types that browsers could execute or that are not images', () => {
    for (const mime of ['image/svg+xml', 'application/pdf', 'text/html', '', undefined]) {
      expect(isAllowedInlineImageMime(mime)).toBe(false);
    }
  });
});

describe('createInlineContentId', () => {
  it('creates unique content ids without surrounding brackets', () => {
    const ids = new Set(Array.from({ length: 20 }, () => createInlineContentId()));

    expect(ids.size).toBe(20);
    for (const id of ids) {
      expect(id).not.toMatch(/[<>]/);
      expect(id.length).toBeGreaterThan(8);
    }
  });
});

describe('resolveInlineImageSources', () => {
  const preview = inlineImagePreviewSrc('image/png', 'cG5nLWJ5dGVz');

  it('replaces data previews of inline attachments with their cid references', () => {
    const attachments: DraftAttachment[] = [
      {
        filename: 'regular.png',
        mime: 'image/png',
        disposition: 'attachment',
        contentId: 'not-inline@homemail',
        data: 'cG5nLWJ5dGVz',
        previewSrc: preview,
      },
      {
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline-1@homemail',
        data: 'cG5nLWJ5dGVz',
        previewSrc: preview,
      },
    ];

    const html = `<p>Before</p><img src="${preview}" alt="inline.png"><img src="https://example.test/remote.png">`;

    expect(resolveInlineImageSources(html, attachments)).toBe(
      '<p>Before</p><img src="cid:inline-1@homemail" alt="inline.png"><img src="https://example.test/remote.png">'
    );
  });

  it('replaces protected preview sources of inline attachments', () => {
    const src = protectedSrc({ contentId: 'inline-2@homemail', attachmentId: 'blob-2' });
    const attachments: DraftAttachment[] = [
      {
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline-2@homemail',
        blobId: 'blob-2',
      },
    ];

    expect(resolveInlineImageSources(`<img src="${src}">`, attachments)).toBe(
      '<img src="cid:inline-2@homemail">'
    );
  });

  it('falls back to the attachment id when the protected token carries no content id', () => {
    const src = protectedSrc({ attachmentId: 'blob-3' });
    const attachments: DraftAttachment[] = [
      {
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: '<inline-3@homemail>',
        blobId: 'blob-3',
      },
    ];

    expect(resolveInlineImageSources(`<img src='${src}'>`, attachments)).toBe(
      "<img src='cid:inline-3@homemail'>"
    );
  });

  it('rewrites an image tag whose attribute value contains a closing angle bracket', () => {
    const attachments: DraftAttachment[] = [
      {
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline@homemail',
        previewSrc: preview,
      },
    ];
    const html = `<img alt=">" src="${preview}" data-cid="inline@homemail">`;

    expect(resolveInlineImageSources(html, attachments)).toBe(
      '<img alt=">" src="cid:inline@homemail">'
    );
  });

  it('rewrites an unquoted src attribute', () => {
    const attachments: DraftAttachment[] = [
      {
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline@homemail',
        previewSrc: preview,
      },
    ];

    expect(resolveInlineImageSources(`<img src=${preview}>`, attachments)).toBe(
      '<img src="cid:inline@homemail">'
    );
  });

  it('rewrites src without touching data-src when both attributes are present', () => {
    const attachments: DraftAttachment[] = [
      {
        filename: 'inline.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'inline@homemail',
        previewSrc: preview,
      },
    ];
    const html = `<img data-src="${preview}" src="${preview}">`;

    expect(resolveInlineImageSources(html, attachments)).toBe(
      `<img data-src="${preview}" src="cid:inline@homemail">`
    );
  });

  it('escapes attribute values written into an image tag', () => {
    const src = '/api/mail/resources/image/new" onerror="alert(1)';

    const refreshed = refreshInlinePreviewSources(
      '<img data-cid="logo@homemail" src="old">',
      new Map([['logo@homemail', src]])
    );

    expect(refreshed).toBe(
      '<img data-cid="logo@homemail" src="/api/mail/resources/image/new&quot; onerror=&quot;alert(1)">'
    );
  });

  it('updates the image source while preserving markup examples in its alt text', () => {
    const alt = `alt='Example: src="sample.png" > preview'`;
    const html = `<img ${alt} src="old.png" data-cid="logo@homemail">`;

    const refreshed = refreshInlinePreviewSources(
      html,
      new Map([['logo@homemail', 'new.png']])
    );

    expect(refreshed).toBe(`<img ${alt} src="new.png" data-cid="logo@homemail">`);
  });

  it('keeps matching cid references and drops raw data URLs without a backing part', () => {
    const html = '<img src="cid:already@homemail"><img src="data:image/png;base64,AAAA">';

    expect(resolveInlineImageSources(html, [])).toBe('<img src="cid:already@homemail">');
  });

  it('drops internal HomeMail preview paths without a backing inline part', () => {
    const src = protectedSrc({ contentId: 'missing@homemail', attachmentId: 'blob-missing' });

    expect(resolveInlineImageSources(`<p>Keep</p><img src="${src}">`, [])).toBe('<p>Keep</p>');
  });

  it('matches duplicate preview sources by the editor data-cid marker', () => {
    const attachments: DraftAttachment[] = [
      {
        filename: 'first.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'first@homemail',
        previewSrc: preview,
      },
      {
        filename: 'second.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'second@homemail',
        previewSrc: preview,
      },
    ];
    const html =
      `<img src="${preview}" data-cid="first@homemail">` +
      `<img src="${preview}" data-cid="second@homemail">`;

    expect(resolveInlineImageSources(html, attachments)).toBe(
      '<img src="cid:first@homemail"><img src="cid:second@homemail">'
    );
  });
});

describe('prepareOutgoingInlineImages', () => {
  const preview = inlineImagePreviewSrc('image/png', 'cG5nLWJ5dGVz');

  it('sends only inline parts referenced by the current HTML', () => {
    const kept: DraftAttachment = {
      filename: 'kept.png',
      mime: 'image/png',
      disposition: 'inline',
      contentId: 'kept@homemail',
      previewSrc: preview,
    };
    const removed: DraftAttachment = {
      filename: 'removed.png',
      mime: 'image/png',
      disposition: 'inline',
      contentId: 'removed@homemail',
      previewSrc: preview,
    };
    const regular: DraftAttachment = {
      filename: 'report.pdf',
      mime: 'application/pdf',
      disposition: 'attachment',
    };

    const prepared = prepareOutgoingInlineImages(
      `<img src="${preview}" data-cid="kept@homemail">`,
      [kept, removed, regular]
    );

    expect(prepared.html).toBe('<img src="cid:kept@homemail">');
    expect(prepared.attachments).toEqual([kept, regular]);
  });

  it('prunes unreferenced inline rows for the next limit check', () => {
    const removed: DraftAttachment = {
      filename: 'removed.png',
      mime: 'image/png',
      disposition: 'inline',
      contentId: 'removed@homemail',
      previewSrc: preview,
    };
    const regular: DraftAttachment = {
      filename: 'report.pdf',
      mime: 'application/pdf',
      disposition: 'attachment',
    };

    expect(pruneUnreferencedInlineAttachments('<p>Hello</p>', [removed, regular])).toEqual([
      regular,
    ]);
  });
});

describe('preview and paste helpers', () => {
  it('refreshes preview sources and annotates restored inline images with data-cid', () => {
    const oldSrc = protectedSrc({ contentId: 'logo@homemail', attachmentId: 'blob-logo' });
    const newSrc = '/api/mail/resources/image/new-token';
    const attachments: DraftAttachment[] = [
      {
        filename: 'logo.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'logo@homemail',
        blobId: 'blob-logo',
      },
    ];

    const annotated = annotateInlineImageCids(`<p><img src="${oldSrc}"></p>`, attachments);
    expect(annotated).toBe(`<p><img data-cid="logo@homemail" src="${oldSrc}"></p>`);
    expect(
      refreshInlinePreviewSources(annotated, new Map([['logo@homemail', newSrc]]))
    ).toBe(`<p><img data-cid="logo@homemail" src="${newSrc}"></p>`);
  });

  it('refreshes identical preview sources strictly by data-cid', () => {
    const shared = inlineImagePreviewSrc('image/png', 'cG5nLWJ5dGVz');
    const html =
      `<img data-cid="first@homemail" src="${shared}">` +
      `<img data-cid="second@homemail" src="${shared}">`;

    const refreshed = refreshInlinePreviewSources(
      html,
      new Map([
        ['first@homemail', '/api/mail/resources/image/first-token.sig'],
        ['second@homemail', '/api/mail/resources/image/second-token.sig'],
      ])
    );

    expect(refreshed).toContain(
      '<img data-cid="first@homemail" src="/api/mail/resources/image/first-token.sig">'
    );
    expect(refreshed).toContain(
      '<img data-cid="second@homemail" src="/api/mail/resources/image/second-token.sig">'
    );
  });

  it('prepares pasted HTML images in place instead of moving them to the end', () => {
    const prepared = preparePastedHtmlInlineImages(
      '<p>Before</p><img src="data:image/png;base64,cG5nLWJ5dGVz" alt="mid.png"><p>After</p>'
    );

    expect(prepared.changed).toBe(true);
    expect(prepared.images).toHaveLength(1);
    const contentId = prepared.images[0]!.contentId;
    expect(prepared.html).toBe(
      `<p>Before</p><img data-cid="${contentId}" src="data:image/png;base64,cG5nLWJ5dGVz" alt="mid.png"><p>After</p>`
    );
    expect(prepared.html.indexOf('Before')).toBeLessThan(prepared.html.indexOf(contentId));
    expect(prepared.html.indexOf(contentId)).toBeLessThan(prepared.html.indexOf('After'));
  });

  it('pads pasted base64 so the attachment API accepts it', () => {
    const prepared = preparePastedHtmlInlineImages(
      '<img src="data:image/png;base64,cA" alt="one.png">'
    );

    expect(prepared.images[0]).toMatchObject({
      mime: 'image/png',
      filename: 'one.png',
      base64: 'cA==',
      previewSrc: 'data:image/png;base64,cA==',
      size: 1,
    });
    expect(
      attachmentInputSchema.safeParse({
        filename: 'one.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: prepared.images[0]!.contentId,
        data: prepared.images[0]!.base64,
      }).success
    ).toBe(true);
  });

  it('drops pasted data images refused by the acceptance check', () => {
    const prepared = preparePastedHtmlInlineImages(
      '<p>Before</p><img src="data:image/svg+xml;base64,PHN2Zy8+"><p>After</p>',
      { acceptImage: () => false }
    );

    expect(prepared.images).toEqual([]);
    expect(prepared.html).toBe('<p>Before</p><p>After</p>');
  });

  it('recognizes absolute protected image URLs by their pathname', () => {
    const relative = protectedSrc({ contentId: 'logo@homemail', attachmentId: 'blob-logo' });
    const absolute = `https://mail.example.test${relative}`;
    const attachments: DraftAttachment[] = [
      {
        filename: 'logo.png',
        mime: 'image/png',
        disposition: 'inline',
        contentId: 'logo@homemail',
        blobId: 'blob-logo',
      },
    ];

    expect(resolveInlineImageSources(`<img src="${absolute}">`, attachments)).toBe(
      '<img src="cid:logo@homemail">'
    );
    expect(resolveInlineImageSources(`<img src="${absolute}">`, [])).toBe('');
    expect(stripUnsafeInlineImageTags(`<p>Keep</p><img src="${absolute}">`)).toBe(
      '<p>Keep</p>'
    );
    expect(extractInlineImageFilesFromHtml(`<p>Keep</p><img src="${absolute}">`)).toEqual({
      files: [],
      html: '<p>Keep</p>',
    });
  });

  it('extracts pasted data images as files and strips internal preview paths', async () => {
    const internal = protectedSrc({ contentId: 'logo@homemail', attachmentId: 'blob-logo' });
    const extracted = extractInlineImageFilesFromHtml(
      `<p><img src="data:image/png;base64,cG5nLWJ5dGVz" alt="paste.png"><img src="${internal}">Text</p>`
    );

    expect(extracted.files).toHaveLength(1);
    expect(extracted.files[0]).toMatchObject({ name: 'paste.png', type: 'image/png' });
    const content = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsText(extracted.files[0]!);
    });
    expect(content).toBe('png-bytes');
    expect(extracted.html).toBe('<p>Text</p>');
  });

  it('removes an unsafe image tag whose alt attribute contains a closing angle bracket', () => {
    const html =
      '<p>Before</p><img alt=">" src="data:image/png;base64,cG5nLWJ5dGVz"><p>After</p>';

    expect(stripUnsafeInlineImageTags(html)).toBe('<p>Before</p><p>After</p>');
    expect(extractInlineImageFilesFromHtml(html).html).toBe('<p>Before</p><p>After</p>');
    const prepared = preparePastedHtmlInlineImages(html);
    expect(prepared.images).toHaveLength(1);
    expect(prepared.html).toBe(
      `<p>Before</p><img data-cid="${prepared.images[0]!.contentId}" alt=">" src="data:image/png;base64,cG5nLWJ5dGVz"><p>After</p>`
    );
  });

  it('removes data image tags whose attributes are separated by slashes', () => {
    const html = '<img/src="data:image/png;base64,AAAA">';

    expect(stripUnsafeInlineImageTags(html)).toBe('');
    expect(resolveInlineImageSources(html, [])).toBe('');
    const prepared = preparePastedHtmlInlineImages(html);
    expect(prepared.images).toHaveLength(1);
    expect(prepared.html).toContain(`data-cid="${prepared.images[0]!.contentId}"`);
    const extracted = extractInlineImageFilesFromHtml(html);
    expect(extracted.files).toHaveLength(1);
    expect(extracted.html).toBe('');
  });

  it('cleans an image tag that follows a tag with a stray or embedded quote', () => {
    for (const prefix of ['<div ">', '<div a=x">', '<div a=x"y>', '<div a=x="y>']) {
      const html = `${prefix}<img src="data:image/png;base64,AAAA">`;

      expect(stripUnsafeInlineImageTags(html)).toBe(prefix);
      expect(resolveInlineImageSources(html, [])).toBe(prefix);
      expect(extractInlineImageFilesFromHtml(html).html).toBe(prefix);
      expect(preparePastedHtmlInlineImages(html).images).toHaveLength(1);
    }
  });

  it('skips comments before cleaning the real image tag that follows them', () => {
    const html =
      '<!-- <img alt=" --><img src="data:image/png;base64,AAAA">';

    expect(stripUnsafeInlineImageTags(html)).toBe('<!-- <img alt=" -->');
    expect(resolveInlineImageSources(html, [])).toBe('<!-- <img alt=" -->');
    expect(extractInlineImageFilesFromHtml(html).html).toBe('<!-- <img alt=" -->');
  });

  it('closes abruptly terminated comments and skips malformed attributes before src', () => {
    const abruptComment = '<!---><img src="data:image/png;base64,AAAA">';
    expect(stripUnsafeInlineImageTags(abruptComment)).toBe('<!--->');
    expect(resolveInlineImageSources(abruptComment, [])).toBe('<!--->');

    for (const tag of [
      '<img = src="data:image/png;base64,AAAA">',
      '<img "a" src="data:image/png;base64,AAAA">',
      '<img alt="x"=y src="data:image/png;base64,AAAA">',
    ]) {
      expect(stripUnsafeInlineImageTags(tag)).toBe('');
      expect(resolveInlineImageSources(tag, [])).toBe('');
    }
  });

  it('uses the shared inline image size limit', () => {
    expect(MAX_INLINE_IMAGE_BYTES).toBe(8 * 1024 * 1024);
  });
});

describe('attachInlineImagePreviews', () => {
  it('links restored inline attachments to the protected image in the draft body', () => {
    const src = protectedSrc({ contentId: 'logo@homemail', attachmentId: 'blob-logo' });
    const attachments: DraftAttachment[] = [
      {
        filename: 'logo.png',
        mime: 'image/png',
        size: 12,
        disposition: 'inline',
        contentId: 'logo@homemail',
        blobId: 'blob-logo',
      },
      {
        filename: 'report.pdf',
        mime: 'application/pdf',
        size: 9,
        disposition: 'attachment',
        blobId: 'blob-report',
      },
    ];

    expect(attachInlineImagePreviews(`<p><img src="${src}"></p>`, attachments)).toEqual([
      expect.objectContaining({ contentId: 'logo@homemail', previewSrc: src }),
      expect.not.objectContaining({ previewSrc: expect.anything() }),
    ]);
  });
});
