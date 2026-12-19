/**
 * Behaviour of the draft save route.
 *
 * Covers the wire attachment shapes (base64 content and stored blob id), the
 * rejection of malformed content and the reporting of a failed attachment save.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  saveDraft: vi.fn(),
  deleteDraft: vi.fn(),
  getAttachmentStream: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { DELETE, POST } from '@/app/api/mail/drafts/route';
import { verifyImageResourceToken } from '@/lib/protected-message-content';
import { DraftConflictError } from '@/providers/stalwart-jmap/stalwart-provider';

const signingEnvironment = {
  SESSION_SECRET: 'test-secret-that-is-longer-than-thirty-two-characters',
};

function draftRequest(body: Record<string, unknown>) {
  return new NextRequest('https://app.example.test/api/mail/drafts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('mail draft route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    process.env.SESSION_SECRET = signingEnvironment.SESSION_SECRET;
    mocks.getSession.mockResolvedValue({ accountId: 'current-account' });
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 99, resetAt: 0 });
    mocks.saveDraft.mockResolvedValue({ id: 'draft-1', attachments: [] });
    mocks.deleteDraft.mockResolvedValue(undefined);
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'report.pdf',
      mime: 'application/pdf',
      size: 9,
    });
    mocks.getMailProviderForAccount.mockReturnValue({
      saveDraft: mocks.saveDraft,
      deleteDraft: mocks.deleteDraft,
      getAttachmentStream: mocks.getAttachmentStream,
    });
  });

  it('stores a newly attached file as bytes with the draft', async () => {
    const response = await POST(
      draftRequest({
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>See attached</p>',
        attachments: [
          {
            filename: 'report.pdf',
            mime: 'application/pdf',
            size: 9,
            data: Buffer.from('pdf-bytes').toString('base64'),
          },
        ],
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, id: 'draft-1', attachments: [] });
    expect(mocks.saveDraft).toHaveBeenCalledWith(
      'current-account',
      expect.objectContaining({
        attachments: [
          {
            filename: 'report.pdf',
            mime: 'application/pdf',
            data: Buffer.from('pdf-bytes'),
          },
        ],
      })
    );
  });

  it('keeps a restored attachment by its blob id instead of its content', async () => {
    const response = await POST(
      draftRequest({
        id: 'draft-1',
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>See attached</p>',
        attachments: [{ filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-report' }],
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.saveDraft).toHaveBeenCalledWith(
      'current-account',
      expect.objectContaining({
        id: 'draft-1',
        attachments: [{ filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-report' }],
      })
    );
  });

  it('forwards inline image metadata and returns previews signed for the replacement draft', async () => {
    mocks.saveDraft.mockResolvedValue({
      id: 'draft-next',
      attachments: [
        {
          filename: 'inline.png',
          mime: 'image/png',
          size: 4,
          blobId: 'blob-inline',
          disposition: 'inline',
          contentId: 'inline@homemail',
        },
      ],
    });

    const response = await POST(
      draftRequest({
        to: ['recipient@example.test'],
        subject: 'Inline',
        html: '<p><img src="cid:inline@homemail"></p>',
        attachments: [
          {
            filename: 'inline.png',
            mime: 'image/png',
            size: 4,
            data: Buffer.from('png').toString('base64'),
            disposition: 'inline',
            contentId: 'inline@homemail',
          },
        ],
      })
    );

    expect(response.status).toBe(200);
    const saved = (await response.json()) as {
      success: boolean;
      id: string;
      attachments: Array<Record<string, any>>;
    };
    expect(saved).toEqual({
      success: true,
      id: 'draft-next',
      attachments: [
        expect.objectContaining({
          filename: 'inline.png',
          mime: 'image/png',
          size: 4,
          blobId: 'blob-inline',
          disposition: 'inline',
          contentId: 'inline@homemail',
          previewSrc: expect.stringMatching(/^\/api\/mail\/resources\/image\//),
        }),
      ],
    });
    const previewUrl = saved.attachments[0]!.previewSrc as string;
    const token = previewUrl.slice('/api/mail/resources/image/'.length);
    expect(verifyImageResourceToken(token, { environment: signingEnvironment })).toMatchObject({
      kind: 'cid',
      accountId: 'current-account',
      messageId: 'draft-next',
      attachmentId: 'blob-inline',
      contentId: 'inline@homemail',
    });
    expect(mocks.saveDraft).toHaveBeenCalledWith(
      'current-account',
      expect.objectContaining({
        html: '<p><img src="cid:inline@homemail"></p>',
        attachments: [
          {
            filename: 'inline.png',
            mime: 'image/png',
            disposition: 'inline',
            contentId: 'inline@homemail',
            data: Buffer.from('png'),
          },
        ],
      })
    );
  });

  it('rejects an inline attachment without a content id or with a non-raster type', async () => {
    const missingContentId = await POST(
      draftRequest({
        to: ['recipient@example.test'],
        subject: 'Inline',
        html: '<p>Body</p>',
        attachments: [
          {
            filename: 'inline.png',
            mime: 'image/png',
            disposition: 'inline',
            data: Buffer.from('png').toString('base64'),
          },
        ],
      })
    );
    const svg = await POST(
      draftRequest({
        to: ['recipient@example.test'],
        subject: 'Inline',
        html: '<p>Body</p>',
        attachments: [
          {
            filename: 'inline.svg',
            mime: 'image/svg+xml',
            disposition: 'inline',
            contentId: 'inline@homemail',
            data: Buffer.from('<svg/>').toString('base64'),
          },
        ],
      })
    );

    expect(missingContentId.status).toBe(400);
    expect(svg.status).toBe(400);
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it('keeps threading headers of a reply draft', async () => {
    const response = await POST(
      draftRequest({
        id: 'draft-1',
        to: ['recipient@example.test'],
        subject: 'Re: Subject',
        html: '<p>Reply</p>',
        inReplyTo: 'original@example.test',
        references: ['root@example.test', 'original@example.test'],
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.saveDraft).toHaveBeenCalledWith(
      'current-account',
      expect.objectContaining({
        inReplyTo: 'original@example.test',
        references: ['root@example.test', 'original@example.test'],
      })
    );
  });

  it('rejects an attachment that carries neither content nor a blob', async () => {
    const response = await POST(
      draftRequest({
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>See attached</p>',
        attachments: [{ filename: 'report.pdf', mime: 'application/pdf' }],
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it('rejects attachment content that is not base64', async () => {
    const response = await POST(
      draftRequest({
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>See attached</p>',
        attachments: [{ filename: 'report.pdf', mime: 'application/pdf', data: 'not base64!' }],
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it('answers a replaced draft with a conflict instead of a server error', async () => {
    mocks.saveDraft.mockRejectedValue(new DraftConflictError('draft-1'));

    const response = await POST(
      draftRequest({
        id: 'draft-1',
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>Body</p>',
      })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Draft conflict',
      message: expect.stringMatching(/no longer exists/),
      code: 'draft_conflict',
    });
  });

  it('does not report a saved draft when the attachment cannot be stored', async () => {
    mocks.saveDraft.mockRejectedValue(new Error('blob store unavailable'));

    const response = await POST(
      draftRequest({
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>See attached</p>',
        attachments: [
          {
            filename: 'report.pdf',
            mime: 'application/pdf',
            data: Buffer.from('pdf-bytes').toString('base64'),
          },
        ],
      })
    );

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.success).toBeUndefined();
    expect(body).toEqual({ error: 'Failed to save draft' });
    expect(JSON.stringify(body)).not.toContain('blob store unavailable');
  });
  it('forwards the selected sender identity to the provider', async () => {
    const response = await POST(
      draftRequest({
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>Body</p>',
        identityId: 'identity-alias',
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.saveDraft).toHaveBeenCalledWith(
      'current-account',
      expect.objectContaining({ identityId: 'identity-alias' })
    );
  });

  it('rejects a restored attachment that is larger than a message may carry', async () => {
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'archive.zip',
      mime: 'application/zip',
      size: 10 * 1024 * 1024 + 1,
    });

    const response = await POST(
      draftRequest({
        id: 'draft-1',
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>Body</p>',
        attachments: [{ filename: 'archive.zip', mime: 'application/zip', blobId: 'blob-report' }],
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it('rejects a restored inline image above the inline image size limit', async () => {
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-inline',
      filename: 'inline.png',
      mime: 'image/png',
      size: 8 * 1024 * 1024 + 1,
    });

    const response = await POST(
      draftRequest({
        id: 'draft-1',
        to: ['recipient@example.test'],
        subject: 'Inline',
        html: '<p><img src="cid:inline@homemail"></p>',
        attachments: [
          {
            filename: 'inline.png',
            mime: 'image/png',
            blobId: 'blob-inline',
            disposition: 'inline',
            contentId: 'inline@homemail',
          },
        ],
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it('rejects an attachment blob that the draft does not hold', async () => {
    mocks.getAttachmentStream.mockResolvedValue(null);

    const response = await POST(
      draftRequest({
        id: 'draft-1',
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>Body</p>',
        attachments: [{ filename: 'report.pdf', mime: 'application/pdf', blobId: 'elsewhere' }],
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it('rejects an oversized draft body before parsing it', async () => {
    const request = new NextRequest('https://app.example.test/api/mail/drafts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '999999999' },
      body: JSON.stringify({ subject: 'Report' }),
    });

    const response = await POST(request);

    expect(response.status).toBe(413);
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it('rejects a draft field above its schema limit', async () => {
    const response = await POST(
      draftRequest({
        to: ['recipient@example.test'],
        subject: 'x'.repeat(1001),
        html: '<p>Body</p>',
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it('rate limits saving a draft', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const request = draftRequest({
      to: ['recipient@example.test'],
      subject: 'Report',
      html: '<p>Body</p>',
    });

    const response = await POST(request);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      'current-account:unknown',
      'api',
      request,
      'unknown'
    );
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it('deletes a draft by id', async () => {
    const response = await DELETE(
      new NextRequest('https://app.example.test/api/mail/drafts?id=draft-1', {
        method: 'DELETE',
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(mocks.deleteDraft).toHaveBeenCalledWith('current-account', 'draft-1');
  });

  it('rejects a draft delete without an id', async () => {
    const response = await DELETE(
      new NextRequest('https://app.example.test/api/mail/drafts', { method: 'DELETE' })
    );

    expect(response.status).toBe(400);
    expect(mocks.deleteDraft).not.toHaveBeenCalled();
  });
});
