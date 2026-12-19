/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMessage: vi.fn(),
  readStorage: vi.fn(),
  drawnTexts: [] as string[],
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('jspdf', () => {
  class FakeJsPDF {
    internal = {
      pageSize: {
        getWidth: () => 210,
        getHeight: () => 297,
      },
    };
    addFileToVFS = vi.fn();
    addFont = vi.fn();
    setFont = vi.fn();
    setFontSize = vi.fn();
    setDrawColor = vi.fn();
    line = vi.fn();
    addPage = vi.fn();
    splitTextToSize = (text: string) => [text];
    text = (text: string | string[]) => {
      mocks.drawnTexts.push(Array.isArray(text) ? text.join('\n') : text);
    };
    output = () => new ArrayBuffer(8);
  }

  return { jsPDF: FakeJsPDF };
});

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: () => ({
    getMessage: mocks.getMessage,
    updateMessageKeywords: vi.fn(),
  }),
}));
vi.mock('@/lib/storage', () => ({
  readStorage: mocks.readStorage,
  writeStorage: vi.fn(),
  withStorageLock: vi.fn(async (_key: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { GET } from '@/app/api/mail/messages/[id]/export/route';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'jmap-account' },
  accounts: { 'jmap-account': {} },
};

describe('PDF export of a message mapped from a JMAP response', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.drawnTexts.length = 0;
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.readStorage.mockImplementation(async (_key: string, fallback: unknown) => fallback);
  });

  it('strips style blocks when JMAP returns the HTML body inside textBody', async () => {
    const provider = new StalwartJMAPProvider();
    (
      provider as unknown as { getClient: () => Promise<unknown> }
    ).getClient = vi.fn().mockResolvedValue({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([
        {
          id: 'message-1',
          threadId: 'thread-1',
          mailboxIds: { inbox: true },
          keywords: {},
          size: 42,
          receivedAt: '2026-06-01T10:00:00Z',
          from: [{ email: 'sender@example.test' }],
          to: [{ email: 'recipient@example.test' }],
          subject: 'HTML only',
          bodyValues: {
            html: {
              value: '<style>.hidden { color: red; }</style><p>Hello&nbsp;world</p>',
            },
          },
          textBody: [{ partId: 'html', type: 'text/html' }],
          htmlBody: [{ partId: 'html', type: 'text/html' }],
        },
      ]),
    });
    mocks.getMessage.mockImplementation((accountId: string, id: string) =>
      provider.getMessage(accountId, id),
    );

    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/export?format=pdf'),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(200);
    const bodyText = mocks.drawnTexts.find((text) => text.includes('Hello'));
    expect(bodyText).toContain('Hello world');
    expect(bodyText).not.toContain('color: red');
  });

  it('strips unclosed style and script blocks from the exported body', async () => {
    mocks.getMessage.mockResolvedValue({
      from: { email: 'sender@example.test' },
      to: [{ email: 'recipient@example.test' }],
      subject: 'Unclosed blocks',
      date: new Date('2026-06-01T10:00:00Z'),
      body: {
        html: '<p>Visible body</p><style>.hidden { color: red; }',
      },
    });

    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/export?format=pdf'),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(200);
    const bodyText = mocks.drawnTexts.find((text) => text.includes('Visible body'));
    expect(bodyText).toBeDefined();
    expect(bodyText).not.toContain('color: red');

    mocks.drawnTexts.length = 0;
    mocks.getMessage.mockResolvedValue({
      from: { email: 'sender@example.test' },
      to: [{ email: 'recipient@example.test' }],
      subject: 'Unclosed script',
      date: new Date('2026-06-01T10:00:00Z'),
      body: { html: '<p>Second body</p><script>alert("hidden")' },
    });

    const second = await GET(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/export?format=pdf'),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(second.status).toBe(200);
    const secondText = mocks.drawnTexts.find((text) => text.includes('Second body'));
    expect(secondText).toBeDefined();
    expect(secondText).not.toContain('alert');
  });

  it('keeps the body text when the head element is not closed', async () => {
    mocks.getMessage.mockResolvedValue({
      from: { email: 'sender@example.test' },
      to: [{ email: 'recipient@example.test' }],
      subject: 'Unclosed head',
      date: new Date('2026-06-01T10:00:00Z'),
      body: {
        html: '<head><title>x</title><body>Текст письма</body>',
      },
    });

    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/export?format=pdf'),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(200);
    const bodyText = mocks.drawnTexts.find((text) => text.includes('Текст письма'));
    expect(bodyText).toBeDefined();
  });

  it('does not fail on out-of-range numeric HTML entities', async () => {
    mocks.getMessage.mockResolvedValue({
      from: { email: 'sender@example.test' },
      to: [{ email: 'recipient@example.test' }],
      subject: 'Numeric entities',
      date: new Date('2026-06-01T10:00:00Z'),
      body: {
        html: '<p>Emoji &#128512; decimal &#999999999; hex &#x110000;</p>',
      },
    });

    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/export?format=pdf'),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(200);
    const bodyText = mocks.drawnTexts.find((text) => text.includes('Emoji'));
    expect(bodyText).toContain('Emoji 😀');
    expect(bodyText).toContain('&#999999999;');
    expect(bodyText).toContain('&#x110000;');
  });

  it('preserves literal HTML examples in the plain-text body', async () => {
    const text = '<div>текст</div>\n<style>p { color: red; }</style>';
    mocks.getMessage.mockResolvedValue({
      from: { email: 'sender@example.test' },
      to: [{ email: 'recipient@example.test' }],
      subject: 'Plain text',
      date: new Date('2026-06-01T10:00:00Z'),
      body: { text, html: '<p>HTML alternative</p>' },
    });

    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/export?format=pdf'),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(200);
    expect(mocks.drawnTexts).toContain(text);
  });
});
