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
    expect(chunksPulled).toBeLessThanOrEqual(30);
    expect(mocks.simpleParser).not.toHaveBeenCalled();
  });

  it('imports a regular EML message', async () => {
    const response = await POST(
      importRequest({ emlContent: 'From: sender@example.test\r\n\r\nBody' })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, messageId: 'imported-message-1' });
    expect(mocks.simpleParser).toHaveBeenCalledOnce();
    expect(mocks.importMessage).toHaveBeenCalledWith(
      'account-1',
      expect.objectContaining({ subject: 'Imported' })
    );
  });
});
