import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getProvider: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getProvider,
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

const FOLDERS = [
  { id: 'inbox', name: 'Inbox', role: 'inbox', unreadCount: 0, totalCount: 0 },
  { id: 'sent', name: 'Sent', role: 'sent', unreadCount: 0, totalCount: 0 },
  { id: 'drafts', name: 'Drafts', role: 'drafts', unreadCount: 0, totalCount: 0 },
];

describe('mail statistics account-wide label counts', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-statistics-labels-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 29, resetAt: 0 });
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('migrates legacy labels and counts unique account-wide messages per keyword', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { writeStorage } = await import('@/lib/storage');
    const { clearStatisticsCache } = await import('@/lib/statistics-cache');
    const { GET } = await import('@/app/api/mail/statistics/route');

    clearStatisticsCache();
    const label = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', { 'message-1': [label.id] });

    const updateMessageKeywords = vi.fn().mockResolvedValue(undefined);
    const getKeywordMessageCount = vi.fn().mockResolvedValue(7);
    mocks.getProvider.mockReturnValue({
      updateMessageKeywords,
      getKeywordMessageCount,
      getFolders: vi.fn().mockResolvedValue(FOLDERS),
      getMessages: vi.fn().mockResolvedValue({ messages: [] }),
      getAccountMessageTotal: vi.fn().mockResolvedValue(19),
    });

    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/statistics'),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
    expect(getKeywordMessageCount).toHaveBeenCalledWith('account-1', '$label_work');
    expect(body.labelStats).toEqual({ [label.id]: 7 });
  });
});
