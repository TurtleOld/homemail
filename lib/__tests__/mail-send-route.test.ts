import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  validateCsrf: vi.fn(),
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  sendMessage: vi.fn(),
  deleteDraft: vi.fn(),
  getAttachment: vi.fn(),
  getAttachmentStream: vi.fn(),
  updateScheduledMessages: vi.fn(),
  writeStorage: vi.fn(),
  loggerError: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/csrf', () => ({ validateCsrf: mocks.validateCsrf }));
vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/email-validator', () => ({
  validateEmailList: (emails: string[]) => ({
    valid: true,
    validEmails: emails,
    invalidEmails: [],
  }),
  sanitizeEmail: (email: string) => email,
}));
vi.mock('@/lib/security-logger', () => ({
  SecurityLogger: { logSuspiciousActivity: vi.fn() },
}));
vi.mock('@/lib/storage', () => ({
  writeStorage: mocks.writeStorage,
  readStorage: vi.fn(),
  encryptData: (value: string) => value,
  decryptData: (value: string) => value,
}));
vi.mock('@/lib/logger', () => ({
  logger: { error: mocks.loggerError, info: vi.fn(), warn: vi.fn() },
}));
vi.mock('@/lib/scheduled-messages', () => ({
  updateScheduledMessages: mocks.updateScheduledMessages,
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { POST } from '@/app/api/mail/send/route';

function sendRequest(body: Record<string, unknown>) {
  return new NextRequest('https://app.example.test/api/mail/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('mail send route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.validateCsrf.mockResolvedValue(true);
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 19, resetAt: 0 });
    mocks.getSession.mockResolvedValue({ accountId: 'current-account' });
    mocks.sendMessage.mockResolvedValue('sent-message-id');
    mocks.deleteDraft.mockResolvedValue(undefined);
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'report.pdf',
      mime: 'application/pdf',
      size: 9,
    });
    mocks.getMailProviderForAccount.mockReturnValue({
      sendMessage: mocks.sendMessage,
      deleteDraft: mocks.deleteDraft,
      getAttachment: mocks.getAttachment,
      getAttachmentStream: mocks.getAttachmentStream,
    });
  });

  it('refuses a send over the account send limit', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const request = sendRequest({
      to: ['owner@example.test'],
      subject: 'Hello',
      html: '<p>Body</p>',
    });

    const response = await POST(request);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('current-account:unknown', 'send', request, 'unknown');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('permanently removes only the saved draft after a successful self-send', async () => {
    const response = await POST(sendRequest({
      to: ['owner@example.test'],
      subject: 'Forwarded message',
      html: '<p>Forwarded body</p>',
      draftId: 'draft-message-id',
    }));

    expect(response.status).toBe(200);
    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    expect(mocks.deleteDraft).toHaveBeenCalledWith('current-account', 'draft-message-id');
  });

  it('passes the original Message-ID and references when sending a reply', async () => {
    const response = await POST(sendRequest({
      to: ['recipient@example.test'],
      subject: 'Re: Hello',
      html: '<p>Reply body</p>',
      inReplyTo: 'original@example.test',
      references: ['root@example.test', 'original@example.test'],
    }));

    expect(response.status).toBe(200);
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      'current-account',
      expect.objectContaining({
        inReplyTo: 'original@example.test',
        references: ['root@example.test', 'original@example.test'],
      })
    );
  });

  it('forwards the read receipt request to the provider', async () => {
    const response = await POST(sendRequest({
      to: ['recipient@example.test'],
      subject: 'Hello',
      html: '<p>Body</p>',
      requestReadReceipt: true,
    }));

    expect(response.status).toBe(200);
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      'current-account',
      expect.objectContaining({ requestReadReceipt: true })
    );
  });

  it('confirms the send when delivery tracking cannot be saved', async () => {
    mocks.writeStorage.mockRejectedValue(new Error('storage is read-only'));

    const response = await POST(sendRequest({
      to: ['recipient@example.test'],
      subject: 'Hello',
      html: '<p>Body</p>',
      requestReadReceipt: true,
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, messageId: 'sent-message-id' });
    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    expect(mocks.loggerError).toHaveBeenCalledWith(
      expect.stringContaining('delivery tracking'),
      expect.any(Error)
    );
  });

  it('warns when the message was sent but could not be moved to Sent', async () => {
    mocks.sendMessage.mockResolvedValue({
      messageId: 'sent-message-id',
      sentFolderMoveFailed: true,
    });

    const response = await POST(sendRequest({
      to: ['recipient@example.test'],
      subject: 'Hello',
      html: '<p>Body</p>',
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      messageId: 'sent-message-id',
      sentFolderMoveFailed: true,
    });
  });

  it('reports a provider failure as an error instead of a successful send', async () => {
    mocks.sendMessage.mockRejectedValue(new Error('upstream refused'));

    const response = await POST(sendRequest({
      to: ['recipient@example.test'],
      subject: 'Hello',
      html: '<p>Body</p>',
      requestReadReceipt: true,
    }));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    expect(mocks.writeStorage).not.toHaveBeenCalled();
  });

  it('returns validation issues as details for an invalid body', async () => {
    const response = await POST(sendRequest({ subject: 'Hello', html: '<p>Hi</p>' }));

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('Invalid input');
    expect(Array.isArray(body.details)).toBe(true);
    expect(body.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'invalid_type',
          path: ['to'],
          message: expect.any(String),
        }),
      ])
    );
  });

  it('forwards inline image metadata to the provider', async () => {
    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Inline',
        html: '<p><img src="cid:inline@homemail"></p>',
        attachments: [
          {
            filename: 'inline.png',
            mime: 'image/png',
            data: Buffer.from('png').toString('base64'),
            disposition: 'inline',
            contentId: 'inline@homemail',
          },
        ],
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      'current-account',
      expect.objectContaining({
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

  it('decodes a newly attached file into bytes for the provider', async () => {
    const response = await POST(
      sendRequest({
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

    expect(response.status).toBe(200);
    expect(mocks.sendMessage).toHaveBeenCalledWith(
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

  it('rejects a restored attachment larger than one message may carry', async () => {
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'archive.zip',
      mime: 'application/zip',
      size: 10 * 1024 * 1024 + 1,
    });

    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>See attached</p>',
        draftId: 'draft-1',
        attachments: [{ filename: 'archive.zip', mime: 'application/zip', blobId: 'blob-report' }],
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('counts restored attachments towards the message size limit', async () => {
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'archive.zip',
      mime: 'application/zip',
      size: 9 * 1024 * 1024,
    });

    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>See attached</p>',
        draftId: 'draft-1',
        attachments: [
          { filename: 'archive.zip', mime: 'application/zip', blobId: 'blob-report' },
          {
            filename: 'photos.zip',
            mime: 'application/zip',
            data: Buffer.alloc(9 * 1024 * 1024, 0x41).toString('base64'),
          },
        ],
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('bounds the bytes read into a queued message', async () => {
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'archive.zip',
      mime: 'application/zip',
      size: 10,
    });
    mocks.getAttachment.mockResolvedValue({
      id: 'blob-report',
      filename: 'archive.zip',
      mime: 'application/zip',
      size: 17 * 1024 * 1024,
      data: Buffer.alloc(17 * 1024 * 1024, 0x41),
    });

    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>See attached</p>',
        draftId: 'draft-1',
        scheduledSend: {
          enabled: true,
          sendAt: new Date(Date.now() + 60_000).toISOString(),
        },
        attachments: [{ filename: 'archive.zip', mime: 'application/zip', blobId: 'blob-report' }],
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.updateScheduledMessages).not.toHaveBeenCalled();
  });

  it('rejects more attachments than one message may carry', async () => {
    const attachments = Array.from({ length: 21 }, (_, index) => ({
      filename: `file-${index}.txt`,
      mime: 'text/plain',
      data: Buffer.from('content').toString('base64'),
    }));

    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Many attachments',
        html: '<p>See attached</p>',
        attachments,
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('rejects an attachment above the size limit', async () => {
    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Huge attachment',
        html: '<p>See attached</p>',
        attachments: [
          {
            filename: 'archive.zip',
            mime: 'application/zip',
            data: Buffer.alloc(10 * 1024 * 1024 + 1, 0x41).toString('base64'),
          },
        ],
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('sends an attachment restored from a draft by its blob id', async () => {
    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>See attached</p>',
        draftId: 'draft-1',
        attachments: [{ filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-report' }],
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      'current-account',
      expect.objectContaining({
        attachments: [{ filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-report' }],
      })
    );
  });

  it('queues the content of a restored attachment instead of its draft part id', async () => {
    mocks.getAttachment.mockResolvedValue({
      id: 'blob-report',
      filename: 'report.pdf',
      mime: 'application/pdf',
      size: 9,
      data: Buffer.from('pdf-bytes'),
    });

    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>See attached</p>',
        draftId: 'draft-1',
        scheduledSend: {
          enabled: true,
          sendAt: new Date(Date.now() + 60_000).toISOString(),
        },
        attachments: [{ filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-report' }],
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.getAttachment).toHaveBeenCalledWith('current-account', 'draft-1', 'blob-report');

    const update = mocks.updateScheduledMessages.mock.calls[0]![0] as (
      queue: Record<string, unknown[]>
    ) => Record<string, Array<{ attachments?: unknown }>>;
    const queue = update({});
    expect(queue['current-account']![0]!.attachments).toEqual([
      { filename: 'report.pdf', mime: 'application/pdf', data: 'cGRmLWJ5dGVz' },
    ]);
  });

  it('keeps inline image metadata on a scheduled message', async () => {
    mocks.getAttachment.mockResolvedValue({
      id: 'blob-inline',
      filename: 'inline.png',
      mime: 'image/png',
      size: 4,
      data: Buffer.from('png'),
    });

    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Inline',
        html: '<p><img src="cid:inline@homemail"></p>',
        draftId: 'draft-1',
        scheduledSend: {
          enabled: true,
          sendAt: new Date(Date.now() + 60_000).toISOString(),
        },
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

    expect(response.status).toBe(200);
    const update = mocks.updateScheduledMessages.mock.calls[0]![0] as (
      queue: Record<string, unknown[]>
    ) => Record<string, Array<{ attachments?: unknown }>>;
    const queue = update({});
    expect(queue['current-account']![0]!.attachments).toEqual([
      {
        filename: 'inline.png',
        mime: 'image/png',
        data: 'cG5n',
        disposition: 'inline',
        contentId: 'inline@homemail',
      },
    ]);
  });
  it('forwards the selected sender identity to the provider', async () => {
    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Hello',
        html: '<p>Body</p>',
        identityId: 'identity-alias',
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      'current-account',
      expect.objectContaining({ identityId: 'identity-alias' })
    );
  });

  it('keeps the selected sender identity on a scheduled message', async () => {
    const response = await POST(
      sendRequest({
        to: ['recipient@example.test'],
        subject: 'Hello',
        html: '<p>Body</p>',
        identityId: 'identity-alias',
        scheduledSend: {
          enabled: true,
          sendAt: new Date(Date.now() + 60_000).toISOString(),
        },
      })
    );

    expect(response.status).toBe(200);
    const update = mocks.updateScheduledMessages.mock.calls[0]![0] as (
      queue: Record<string, unknown[]>
    ) => Record<string, Array<{ identityId?: string }>>;
    const queue = update({});
    expect(queue['current-account']![0]!.identityId).toBe('identity-alias');
  });
});
