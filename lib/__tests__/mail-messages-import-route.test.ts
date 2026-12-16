import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  importMessage: vi.fn(),
  simpleParser: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('mailparser', () => ({ simpleParser: mocks.simpleParser }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { POST } from '@/app/api/mail/messages/import/route';

function importRequest(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest('https://app.example.test/api/mail/messages/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('POST /api/mail/messages/import', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 9, resetAt: 0 });
    mocks.importMessage.mockResolvedValue('imported-message-1');
    mocks.getMailProviderForAccount.mockReturnValue({ importMessage: mocks.importMessage });
    mocks.simpleParser.mockResolvedValue({
      from: { value: [{ address: 'sender@example.test', name: 'Sender' }] },
      to: { value: [{ address: 'recipient@example.test' }] },
      cc: undefined,
      bcc: undefined,
      subject: 'Imported',
      html: '<p>Body</p>',
      text: 'Body',
      date: new Date('2026-01-01T00:00:00Z'),
      attachments: [],
    });
  });

  it('refuses an import over the import limit before parsing', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const request = importRequest({ emlContent: 'From: sender@example.test\r\n\r\nBody' });

    const response = await POST(request);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('account-1:unknown', 'mail_import', request, 'unknown');
    expect(mocks.simpleParser).not.toHaveBeenCalled();
  });

  it('rejects an oversized EML body before mailparser runs', async () => {
    const response = await POST(
      importRequest(
        { emlContent: 'From: sender@example.test\r\n\r\nBody' },
        { 'content-length': '999999999' }
      )
    );

    expect(response.status).toBe(413);
    expect(mocks.simpleParser).not.toHaveBeenCalled();
    expect(mocks.importMessage).not.toHaveBeenCalled();
  });

  it('stops reading an oversized EML stream without Content-Length before mailparser runs', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(1024 * 1024));
    let chunksPulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new NextRequest('https://app.example.test/api/mail/messages/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      duplex: 'half',
    } as unknown as ConstructorParameters<typeof NextRequest>[1]);

    const response = await POST(request);

    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(37);
    expect(mocks.simpleParser).not.toHaveBeenCalled();
  });

  it('imports a regular EML message', async () => {
    const eml = 'From: sender@example.test\r\n\r\nBody';
    const response = await POST(importRequest({ emlContent: eml }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, messageId: 'imported-message-1' });
    expect(mocks.simpleParser).toHaveBeenCalledOnce();
    expect(mocks.importMessage).toHaveBeenCalledWith(
      'account-1',
      expect.objectContaining({
        subject: 'Imported',
        emlContent: eml,
        folderId: 'inbox',
      })
    );
  });

  it('forwards the raw source including thread and DKIM headers', async () => {
    const eml = [
      'From: sender@example.test',
      'To: recipient@example.test',
      'Message-ID: <imported@example.test>',
      'In-Reply-To: <parent@example.test>',
      'References: <root@example.test>',
      'DKIM-Signature: v=1; b=abc123',
      'Subject: Imported',
      '',
      'Body',
    ].join('\r\n');

    const response = await POST(importRequest({ emlContent: eml, folderId: 'archive' }));

    expect(response.status).toBe(200);
    expect(mocks.importMessage).toHaveBeenCalledWith(
      'account-1',
      expect.objectContaining({
        emlContent: eml,
        folderId: 'archive',
      })
    );
  });
  it('imports raw base64 EML bytes without UTF-8 re-encoding', async () => {
    const raw = Buffer.from([
      0x46, 0x72, 0x6f, 0x6d, 0x3a, 0x20, 0x73, 0x65, 0x6e, 0x64, 0x65, 0x72, 0x40,
      0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x2e, 0x74, 0x65, 0x73, 0x74, 0x0d,
      0x0a, 0x0d, 0x0a, 0xe9, 0xff, 0x00, 0x80,
    ]);

    const response = await POST(importRequest({ emlBase64: raw.toString('base64') }));

    expect(response.status).toBe(200);
    const parsedInput = mocks.simpleParser.mock.calls[0]![0] as Buffer;
    expect(Buffer.isBuffer(parsedInput)).toBe(true);
    expect(parsedInput.equals(raw)).toBe(true);
    const forwarded = mocks.importMessage.mock.calls[0]![1] as { emlContent: Buffer };
    expect(Buffer.isBuffer(forwarded.emlContent)).toBe(true);
    expect(forwarded.emlContent.equals(raw)).toBe(true);
  });

  it('rejects a base64 EML body that is not valid base64', async () => {
    const response = await POST(importRequest({ emlBase64: 'not base64!' }));

    expect(response.status).toBe(400);
    expect(mocks.importMessage).not.toHaveBeenCalled();
  });
  it('accepts a multi-megabyte base64 EML without overflowing the validator stack', async () => {
    const raw = Buffer.alloc(5 * 1024 * 1024 + 13, 0x41);
    const response = await POST(importRequest({ emlBase64: raw.toString('base64') }));

    expect(response.status).toBe(200);
    const forwarded = mocks.importMessage.mock.calls[0]![1] as { emlContent: Buffer };
    expect(forwarded.emlContent.length).toBe(raw.length);
  });

  it('accepts an EML whose base64 JSON body is above the decoded EML limit', async () => {
    const raw = Buffer.alloc(20 * 1024 * 1024, 0x41);
    const response = await POST(importRequest({ emlBase64: raw.toString('base64') }));

    expect(response.status).toBe(200);
    const forwarded = mocks.importMessage.mock.calls[0]![1] as { emlContent: Buffer };
    expect(forwarded.emlContent.length).toBe(raw.length);
  });

  it('rejects an EML whose decoded size is above the decoded EML limit', async () => {
    const raw = Buffer.alloc(25 * 1024 * 1024 + 3, 0x41);
    const response = await POST(importRequest({ emlBase64: raw.toString('base64') }));

    expect(response.status).toBe(413);
    expect(mocks.simpleParser).not.toHaveBeenCalled();
    expect(mocks.importMessage).not.toHaveBeenCalled();
  });
});
