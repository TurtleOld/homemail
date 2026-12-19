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
  getMailProviderForAccount: () => ({ getMessage: mocks.getMessage }),
}));
vi.mock('@/lib/storage', () => ({ readStorage: mocks.readStorage }));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { GET } from '@/app/api/mail/messages/[id]/export/route';

describe('GET /api/mail/messages/[id]/export?format=pdf with labels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.drawnTexts.length = 0;
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.getMessage.mockResolvedValue({
      id: 'message-1',
      threadId: 'thread-1',
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [{ email: 'recipient@example.test', name: 'Recipient' }],
      subject: 'Subject',
      date: new Date('2026-01-01T10:00:00Z'),
      body: { text: 'Body' },
      attachments: [],
      flags: { unread: false, starred: false, important: false, hasAttachments: false },
      keywords: { $label_work: true },
    });
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === 'labels:account-1') {
        return [
          {
            id: 'label-work',
            name: 'Work',
            color: '#112233',
            keyword: '$label_work',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ];
      }
      return fallback;
    });
  });

  it('strips style blocks and decodes entities from the exported body text', async () => {
    mocks.getMessage.mockResolvedValue({
      id: 'message-1',
      threadId: 'thread-1',
      from: { email: 'sender@example.test', name: 'Sender' },
      date: new Date('2026-01-01T10:00:00Z'),
      subject: '',
      body: {
        html: '<style>.hidden { color: red; }</style><p>Hello&nbsp;&amp;&nbsp;world &lt;3</p>',
      },
      attachments: [],
      flags: { unread: false, starred: false, important: false, hasAttachments: false },
    });

    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/export?format=pdf'),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(200);
    const bodyText = mocks.drawnTexts.find((text) => text.includes('Hello'));
    expect(bodyText).toContain('Hello & world <3');
    expect(bodyText).not.toContain('color: red');
    expect(mocks.drawnTexts.some((text) => text.includes('без темы'))).toBe(false);
  });

  it('writes the computed label names into the exported PDF', async () => {
    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/export?format=pdf'),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(mocks.drawnTexts.some((text) => text.includes('Labels: Work'))).toBe(true);
  });
});
