/**
 * Attachment access of the Stalwart provider.
 *
 * Locating an attachment reads the message structure only; the content is
 * moved as a stream, so neither the message body nor the attachment itself is
 * buffered before the caller asks for it.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { AttachmentMissingError } from '@/providers/mail-provider';

function withClient(provider: StalwartJMAPProvider, client: Record<string, unknown>) {
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue({
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'jmap-account' },
        accounts: { 'jmap-account': {} },
      }),
      ...client,
    });
}

function bodyStructure() {
  return {
    type: 'multipart/mixed',
    subParts: [
      { type: 'text/plain', partId: '1', blobId: 'body-blob' },
      {
        type: 'application/pdf',
        partId: '2',
        blobId: 'blob-report',
        name: 'report.pdf',
        size: 9,
        disposition: 'attachment',
      },
    ],
  };
}

function emailWithStructure() {
  return { id: 'message-1', bodyStructure: bodyStructure() };
}

describe('StalwartJMAPProvider.getAttachmentStream', () => {
  it('resolves the attachment from the message structure alone', async () => {
    const provider = new StalwartJMAPProvider();
    const getEmails = vi.fn().mockResolvedValue([emailWithStructure()]);
    const downloadBlob = vi.fn();
    withClient(provider, { getEmails, downloadBlob });

    const handle = await provider.getAttachmentStream('account-1', 'message-1', 'blob-report');

    expect(getEmails).toHaveBeenCalledWith(['message-1'], {
      accountId: 'jmap-account',
      properties: ['id', 'bodyStructure', 'attachments'],
    });
    expect(handle).toMatchObject({
      id: 'blob-report',
      filename: 'report.pdf',
      mime: 'application/pdf',
      disposition: 'attachment',
    });
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('resolves an attachment from the server attachments list with a null disposition', async () => {
    const provider = new StalwartJMAPProvider();
    const getEmails = vi.fn().mockResolvedValue([
      {
        id: 'message-1',
        bodyStructure: {
          type: 'multipart/mixed',
          subParts: [{ type: 'text/plain', partId: '1', blobId: 'body-blob' }],
        },
        attachments: [
          {
            type: 'application/pdf',
            blobId: 'blob-report',
            name: 'report.pdf',
            size: 9,
            disposition: null,
          },
        ],
      },
    ]);
    withClient(provider, { getEmails, downloadBlob: vi.fn() });

    const handle = await provider.getAttachmentStream('account-1', 'message-1', 'blob-report');

    expect(handle).toMatchObject({
      id: 'blob-report',
      filename: 'report.pdf',
      mime: 'application/pdf',
      disposition: 'attachment',
    });
  });

  it('streams the content only when the caller opens it', async () => {
    const provider = new StalwartJMAPProvider();
    const downloadBlob = vi.fn().mockResolvedValue(
      new Response('pdf-bytes', { status: 200 })
    );
    withClient(provider, {
      getEmails: vi.fn().mockResolvedValue([emailWithStructure()]),
      downloadBlob,
    });

    const handle = await provider.getAttachmentStream('account-1', 'message-1', 'blob-report');
    const stream = await handle!.openStream();

    expect(downloadBlob).toHaveBeenCalledWith('blob-report', 'jmap-account', {
      name: 'report.pdf',
      type: 'application/pdf',
    });
    expect(await new Response(stream).text()).toBe('pdf-bytes');
  });

  it('marks content the server no longer has as missing', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, {
      getEmails: vi.fn().mockResolvedValue([emailWithStructure()]),
      downloadBlob: vi.fn().mockResolvedValue(new Response('', { status: 404 })),
    });

    const handle = await provider.getAttachmentStream('account-1', 'message-1', 'blob-report');

    await expect(handle!.openStream()).rejects.toBeInstanceOf(AttachmentMissingError);
  });

  it.each([401, 403])(
    'cancels the body and keeps the HTTP %i status for an unauthorized download',
    async (status) => {
      const provider = new StalwartJMAPProvider();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull() {},
        cancel() {
          cancelled = true;
        },
      });
      withClient(provider, {
        getEmails: vi.fn().mockResolvedValue([emailWithStructure()]),
        downloadBlob: vi.fn().mockResolvedValue(new Response(body, { status })),
      });

      const handle = await provider.getAttachmentStream('account-1', 'message-1', 'blob-report');
      const error = await handle!
        .openStream()
        .catch((caught: Error) => caught);

      expect(error).toMatchObject({ status });
      expect(cancelled).toBe(true);
    }
  );

  it('reports an upstream failure as a failure, not as a missing attachment', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, {
      getEmails: vi.fn().mockResolvedValue([emailWithStructure()]),
      downloadBlob: vi.fn().mockResolvedValue(new Response('', { status: 503 })),
    });

    const handle = await provider.getAttachmentStream('account-1', 'message-1', 'blob-report');

    await expect(handle!.openStream()).rejects.toThrow('Failed to download attachment');
  });

  it('lets a failed lookup reach the caller instead of reporting a missing attachment', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, {
      getEmails: vi.fn().mockRejectedValue(new Error('JMAP request failed')),
      downloadBlob: vi.fn(),
    });

    await expect(
      provider.getAttachmentStream('account-1', 'message-1', 'blob-report')
    ).rejects.toThrow('JMAP request failed');
  });

  it('returns nothing when the part is not part of the message', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, {
      getEmails: vi.fn().mockResolvedValue([emailWithStructure()]),
      downloadBlob: vi.fn(),
    });

    expect(
      await provider.getAttachmentStream('account-1', 'message-1', 'blob-missing')
    ).toBeNull();
  });

  it('returns nothing when the message is gone', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, { getEmails: vi.fn().mockResolvedValue([]), downloadBlob: vi.fn() });

    expect(
      await provider.getAttachmentStream('account-1', 'message-1', 'blob-report')
    ).toBeNull();
  });
});

describe('StalwartJMAPProvider.getAttachment', () => {
  it('buffers the streamed content for callers that need the bytes', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, {
      getEmails: vi.fn().mockResolvedValue([emailWithStructure()]),
      downloadBlob: vi.fn().mockResolvedValue(new Response('pdf-bytes', { status: 200 })),
    });

    const attachment = await provider.getAttachment('account-1', 'message-1', 'blob-report');

    expect(attachment?.data).toEqual(Buffer.from('pdf-bytes'));
    expect(attachment?.filename).toBe('report.pdf');
  });

  it('returns nothing instead of a partial buffer when a lookup fails', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, {
      getEmails: vi.fn().mockRejectedValue(new Error('JMAP request failed')),
      downloadBlob: vi.fn(),
    });

    expect(await provider.getAttachment('account-1', 'message-1', 'blob-report')).toBeNull();
  });

  it('returns nothing instead of a partial buffer when the download fails', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, {
      getEmails: vi.fn().mockResolvedValue([emailWithStructure()]),
      downloadBlob: vi.fn().mockResolvedValue(new Response('', { status: 500 })),
    });

    expect(await provider.getAttachment('account-1', 'message-1', 'blob-report')).toBeNull();
  });
});
