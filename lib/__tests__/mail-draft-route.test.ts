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
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));

import { DELETE, POST } from '@/app/api/mail/drafts/route';
import { DraftConflictError } from '@/providers/stalwart-jmap/stalwart-provider';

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
    mocks.getSession.mockResolvedValue({ accountId: 'current-account' });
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
