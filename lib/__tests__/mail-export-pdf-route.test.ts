/**
 * PDF export of a message.
 *
 * Cyrillic mail has to stay readable in the exported document, which needs a
 * Unicode font embedded in the PDF instead of the built-in Latin-only ones.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMessage: vi.fn(),
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: () => ({ getMessage: mocks.getMessage }),
}));
vi.mock('@/lib/storage', () => ({ readStorage: vi.fn().mockResolvedValue({}) }));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { GET } from '@/app/api/mail/messages/[id]/export/route';

function pdfRequest() {
  return new NextRequest(
    'https://app.example.test/api/mail/messages/message-1/export?format=pdf'
  );
}

describe('GET /api/mail/messages/[id]/export?format=pdf', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.getMessage.mockResolvedValue({
      id: 'message-1',
      threadId: 'thread-1',
      from: { email: 'sender@example.test', name: 'Отправитель' },
      to: [{ email: 'recipient@example.test', name: 'Получатель' }],
      subject: 'Привет, мир',
      date: new Date('2026-01-01T10:00:00Z'),
      body: { text: 'Проверка кириллицы в PDF' },
      attachments: [],
      flags: { unread: false, starred: false, important: false, hasAttachments: false },
    });
  });

  it('finds the bundled font when the process runs outside the repository root', async () => {
    const originalCwd = process.cwd();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-pdf-cwd-'));
    try {
      process.chdir(tempDir);
      const response = await GET(pdfRequest(), {
        params: Promise.resolve({ id: 'message-1' }),
      });
      expect(response.status).toBe(200);
    } finally {
      process.chdir(originalCwd);
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('embeds a Unicode font that can render Cyrillic', async () => {
    const response = await GET(pdfRequest(), {
      params: Promise.resolve({ id: 'message-1' }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    const pdf = Buffer.from(await response.arrayBuffer()).toString('latin1');
    expect(pdf.startsWith('%PDF')).toBe(true);
    expect(pdf).toContain('Geist');
    expect(pdf.length).toBeGreaterThan(10_000);
  });
});
