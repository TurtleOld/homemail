/**
 * Behaviour of the bulk export route.
 *
 * An export has to be the message as the server stores it — attachments
 * included — so it is built from the RFC 822 source and relayed as a stream,
 * and a thread whose messages share a subject must not collapse into one file.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { strFromU8, unzipSync } from 'fflate';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  getMessageSources: vi.fn(),
  getMessage: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/logger', () => ({
  logger: { error: mocks.loggerError, warn: vi.fn(), info: vi.fn() },
}));

import { POST } from '@/app/api/mail/messages/bulk/export/route';

/**
 * Builds a source handle over one message.
 *
 * Args:
 *   subject: Subject the server reports for the message.
 *   content: RFC 822 source the handle streams.
 *
 * Returns:
 *   The handle a provider would return.
 */
function source(subject: string, content: string) {
  return {
    size: content.length,
    diagnostics: {
      from: { email: 'sender@example.test' },
      to: [],
      subject,
      spf: { status: 'none' },
      dkim: { status: 'none' },
      dmarc: { status: 'none' },
    },
    openStream: vi.fn().mockImplementation(async () => streamOf(content)),
  };
}

/**
 * Builds a stream that emits the given text as its only chunk.
 *
 * Args:
 *   content: Text the stream carries.
 *
 * Returns:
 *   The byte stream.
 */
function streamOf(content: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(content));
      controller.close();
    },
  });
}

/**
 * Builds a stream whose second chunk waits for the test to release it.
 *
 * A route that builds the whole archive before replying deadlocks here, which
 * is exactly what a streamed export must not do.
 *
 * Args:
 *   first: Chunk available immediately.
 *   release: Resolver that lets the rest of the source through.
 *
 * Returns:
 *   The stream and the function that releases it.
 */
function gatedStream(first: string) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(first));
      await gate;
      controller.enqueue(new TextEncoder().encode('-rest'));
      controller.close();
    },
  });

  return { stream, release };
}

/**
 * Reads a streaming reply into one buffer.
 *
 * Args:
 *   response: Reply of the export route.
 *
 * Returns:
 *   Every byte the reply carried.
 */
async function readArchive(response: Response): Promise<Buffer> {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }

  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

/**
 * Builds a POST request for the bulk export route.
 *
 * Args:
 *   body: JSON payload of the request.
 *
 * Returns:
 *   The request the route handler receives.
 */
function exportRequest(body: Record<string, unknown>) {
  return new NextRequest('https://app.example.test/api/mail/messages/bulk/export', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('bulk export route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'current-account' });
    mocks.getMailProviderForAccount.mockReturnValue({
      getMessageSources: mocks.getMessageSources,
      getMessage: mocks.getMessage,
    });
  });

  it('exports the raw source of every message in one archive', async () => {
    mocks.getMessageSources.mockImplementation(async (_accountId: string, messageIds: string[]) =>
      new Map(
        messageIds.map((messageId) => [
          messageId,
          source(
            'Quarterly report',
            `Subject: Quarterly report\r\nContent-Disposition: attachment; filename="report.pdf"\r\n\r\n${messageId}-attachment-bytes`
          ),
        ])
      )
    );

    const response = await POST(exportRequest({ messageIds: ['message-1', 'message-2'] }));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/zip');
    // Both messages are resolved by one provider call, not one request each.
    expect(mocks.getMessageSources).toHaveBeenCalledTimes(1);
    expect(mocks.getMessageSources).toHaveBeenCalledWith('current-account', [
      'message-1',
      'message-2',
    ]);

    const zip = unzipSync(new Uint8Array(await readArchive(response)));
    const entries = Object.keys(zip).sort();

    // The same subject must not make the second message overwrite the first.
    expect(entries).toEqual(['Quarterly_report_message-1.eml', 'Quarterly_report_message-2.eml']);
    expect(strFromU8(zip[entries[0]!]!)).toBe(
      `Subject: Quarterly report\r\nContent-Disposition: attachment; filename="report.pdf"\r\n\r\nmessage-1-attachment-bytes`
    );
    expect(strFromU8(zip[entries[1]!]!)).toBe(
      `Subject: Quarterly report\r\nContent-Disposition: attachment; filename="report.pdf"\r\n\r\nmessage-2-attachment-bytes`
    );
    expect(mocks.getMessage).not.toHaveBeenCalled();
  });

  it('relays the archive before the message has been read in full', async () => {
    const { stream, release } = gatedStream('mail-a');
    mocks.getMessageSources.mockResolvedValue(
      new Map([
        ['message-1', { ...source('Report', 'mail-a'), openStream: vi.fn().mockImplementation(async () => stream) }],
      ])
    );

    const response = await POST(exportRequest({ messageIds: ['message-1'] }));
    const reader = response.body!.getReader();
    const first = await reader.read();

    expect(first.done).toBe(false);
    expect(first.value!.length).toBeGreaterThan(0);

    release();
    const chunks: Uint8Array[] = [first.value!];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value!);
    }

    const zip = unzipSync(new Uint8Array(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))));
    expect(strFromU8(zip['Report_message-1.eml']!)).toBe('mail-a-rest');
  });

  it('keeps two messages apart even when sanitizing makes their ids look alike', async () => {
    mocks.getMessageSources.mockImplementation(async (_accountId: string, messageIds: string[]) =>
      new Map(messageIds.map((messageId) => [messageId, source('Report', `body of ${messageId}`)]))
    );

    const response = await POST(exportRequest({ messageIds: ['_abc', 'abc'] }));

    const zip = unzipSync(new Uint8Array(await readArchive(response)));
    const entries = Object.keys(zip).sort();

    expect(entries).toEqual(['Report_abc.eml', 'Report_abc_2.eml']);
    expect(strFromU8(zip['Report_abc.eml']!)).toBe('body of _abc');
    expect(strFromU8(zip['Report_abc_2.eml']!)).toBe('body of abc');
  });

  it('keeps names apart on a case-insensitive file system', async () => {
    mocks.getMessageSources.mockImplementation(async (_accountId: string, messageIds: string[]) =>
      new Map(messageIds.map((messageId) => [messageId, source('Report', `body of ${messageId}`)]))
    );

    const response = await POST(exportRequest({ messageIds: ['M1', 'm1'] }));

    const zip = unzipSync(new Uint8Array(await readArchive(response)));

    expect(Object.keys(zip)).toHaveLength(2);
  });

  it('keeps a long subject from producing a name no file system accepts', async () => {
    mocks.getMessageSources.mockResolvedValue(
      new Map([['message-1', source('A'.repeat(400), 'body')]])
    );

    const response = await POST(exportRequest({ messageIds: ['message-1'] }));

    const zip = unzipSync(new Uint8Array(await readArchive(response)));
    const [name] = Object.keys(zip);

    expect(Buffer.byteLength(name!, 'utf-8')).toBeLessThanOrEqual(255);
  });

  it('reports how many messages the archive really carries', async () => {
    mocks.getMessageSources.mockResolvedValue(
      new Map([['message-2', source('Report', 'surviving-message-bytes')]])
    );

    const response = await POST(exportRequest({ messageIds: ['gone', 'message-2'] }));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-exported-count')).toBe('1');

    const zip = unzipSync(new Uint8Array(await readArchive(response)));
    const entries = Object.keys(zip);

    expect(entries).toHaveLength(1);
    expect(strFromU8(zip[entries[0]!]!)).toBe('surviving-message-bytes');
  });

  it('fails the export instead of shipping an archive with a silent gap', async () => {
    mocks.getMessageSources.mockRejectedValue(new Error('Failed to download message source'));

    const response = await POST(exportRequest({ messageIds: ['message-1', 'message-2'] }));

    expect(response.status).toBe(500);
  });

  it('exports one message as its own RFC 822 file', async () => {
    mocks.getMessageSources.mockResolvedValue(
      new Map([
        ['message-1', source('Quarterly report', 'Subject: Quarterly report\r\n\r\nraw-eml-bytes')],
      ])
    );

    const response = await POST(exportRequest({ messageIds: ['message-1'], format: 'eml' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('message/rfc822');
    expect(response.headers.get('content-disposition')).toContain('message-1.eml');
    expect(await response.text()).toBe('Subject: Quarterly report\r\n\r\nraw-eml-bytes');
  });

  it('refuses an EML export of several messages', async () => {
    const response = await POST(
      exportRequest({ messageIds: ['message-1', 'message-2'], format: 'eml' })
    );

    expect(response.status).toBe(400);
    expect(mocks.getMessageSources).not.toHaveBeenCalled();
  });

  it('exports the archive by default when no format is given', async () => {
    mocks.getMessageSources.mockResolvedValue(
      new Map([['message-1', source('Report', 'raw-eml-bytes')]])
    );

    const response = await POST(exportRequest({ messageIds: ['message-1'] }));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/zip');
  });

  it('reports an export that found nothing to export', async () => {
    mocks.getMessageSources.mockResolvedValue(new Map());

    const response = await POST(exportRequest({ messageIds: ['gone'] }));

    expect(response.status).toBe(404);
  });

  it('cancels a message stream that was still opening when the export was cancelled', async () => {
    const upstreamCancel = vi.fn();
    let signalOpened = () => {};
    const opening = new Promise<void>((resolve) => {
      signalOpened = resolve;
    });
    let releaseOpen = () => {};
    const opened = new Promise<ReadableStream<Uint8Array>>((resolve) => {
      releaseOpen = () => resolve(
        new ReadableStream<Uint8Array>({
          start() {},
          cancel: upstreamCancel,
        })
      );
    });

    mocks.getMessageSources.mockResolvedValue(
      new Map([
        [
          'message-1',
          {
            ...source('Report', 'mail-a'),
            openStream: vi.fn().mockImplementation(() => {
              signalOpened();
              return opened;
            }),
          },
        ],
      ])
    );

    const response = await POST(exportRequest({ messageIds: ['message-1'] }));
    const reader = response.body!.getReader();
    const firstRead = reader.read();

    await opening;
    await reader.cancel();
    releaseOpen();
    await firstRead.catch(() => {});

    // Nobody reads the archive any more, so the stream opened after the cancel
    // has to be stopped by the route itself.
    await vi.waitFor(() => expect(upstreamCancel).toHaveBeenCalled());
  });

  it('requires an authenticated session', async () => {
    mocks.getSession.mockResolvedValue(null);

    const response = await POST(exportRequest({ messageIds: ['message-1'] }));

    expect(response.status).toBe(401);
    expect(mocks.getMessageSources).not.toHaveBeenCalled();
  });
});
