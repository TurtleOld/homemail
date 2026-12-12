/**
 * Behaviour of the attachment download route.
 *
 * The route relays the attachment as it arrives: it must not buffer the file,
 * must not trust the size the server reported for it, and must keep serving
 * unknown or renderable types as a download of opaque bytes.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  getAttachmentStream: vi.fn(),
  getAttachment: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import { GET } from '@/app/api/mail/attachments/[id]/download/route';
import { AttachmentMissingError } from '@/providers/mail-provider';

function streamOf(content: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(content));
      controller.close();
    },
  });
}

/**
 * Builds a stream whose last chunk waits for the test to release it.
 *
 * A route that buffers the whole attachment before replying deadlocks here,
 * which is exactly what a streamed reply must not do.
 *
 * Args:
 *   first: Chunk available immediately.
 *   last: Chunk released by the returned function.
 *
 * Returns:
 *   The stream and the function that releases the last chunk.
 */
function gatedStream(first: string, last: string) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(first));
      await gate;
      controller.enqueue(new TextEncoder().encode(last));
      controller.close();
    },
  });

  return { stream, release };
}

function request() {
  return new NextRequest(
    'https://app.example.test/api/mail/attachments/blob-report/download?messageId=message-1'
  );
}

function call() {
  return GET(request(), { params: Promise.resolve({ id: 'blob-report' }) });
}

describe('attachment download route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'current-account' });
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'report.pdf',
      mime: 'application/pdf',
      size: 900,
      openStream: vi.fn().mockImplementation(async () => streamOf('pdf-bytes')),
    });
    mocks.getMailProviderForAccount.mockReturnValue({
      getAttachmentStream: mocks.getAttachmentStream,
      getAttachment: mocks.getAttachment,
    });
  });

  it('relays the streamed content instead of a buffered copy', async () => {
    const response = await call();

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('pdf-bytes');
    expect(mocks.getAttachment).not.toHaveBeenCalled();
  });

  it('sends the first chunk before the attachment has been read in full', async () => {
    const { stream, release } = gatedStream('first-chunk', 'last-chunk');
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'report.pdf',
      mime: 'application/pdf',
      size: 20,
      openStream: vi.fn().mockImplementation(async () => stream),
    });

    const response = await call();
    const reader = response.body!.getReader();

    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first-chunk');

    release();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('last-chunk');
  });

  it('leaves the length to the streamed body instead of the reported size', async () => {
    const response = await call();

    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('content-disposition')).toContain('filename="report.pdf"');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('serves a renderable type as opaque bytes', async () => {
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'invoice.html',
      mime: 'text/html',
      size: 10,
      openStream: vi.fn().mockImplementation(async () => streamOf('<script></script>')),
    });

    const response = await call();

    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('content-disposition')).toContain('attachment;');
  });

  it('requires an authenticated session', async () => {
    mocks.getSession.mockResolvedValue(null);

    const response = await call();

    expect(response.status).toBe(401);
    expect(mocks.getAttachmentStream).not.toHaveBeenCalled();
  });

  it('reports an attachment the provider cannot resolve', async () => {
    mocks.getAttachmentStream.mockResolvedValue(null);

    const response = await call();

    expect(response.status).toBe(404);
  });

  it('reports an attachment whose content is gone as missing', async () => {
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'report.pdf',
      mime: 'application/pdf',
      size: 9,
      openStream: vi.fn().mockRejectedValue(new AttachmentMissingError('gone')),
    });

    const response = await call();

    expect(response.status).toBe(404);
  });

  it('reports an upstream failure while reading the content as a server error', async () => {
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: 'report.pdf',
      mime: 'application/pdf',
      size: 9,
      openStream: vi.fn().mockRejectedValue(new Error('Failed to download attachment: 503')),
    });

    const response = await call();

    expect(response.status).toBe(502);
  });

  it('reports a failed lookup as a server error instead of a missing attachment', async () => {
    mocks.getAttachmentStream.mockRejectedValue(new Error('JMAP request failed'));

    const response = await call();

    expect(response.status).toBe(502);
  });

  it('keeps a long name with emoji intact in the header', async () => {
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-report',
      filename: `${'отчёт'.repeat(80)}📄.pdf`,
      mime: 'application/pdf',
      size: 9,
      openStream: vi.fn().mockImplementation(async () => streamOf('pdf-bytes')),
    });

    const response = await call();
    const disposition = response.headers.get('content-disposition')!;

    expect(response.status).toBe(200);
    expect(() => decodeURIComponent(disposition)).not.toThrow();
    expect(disposition).toContain("filename*=UTF-8''");
  });
});
