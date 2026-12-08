/**
 * Behaviour of the archive route.
 *
 * Covers the folder the messages are moved to: only a real archive folder may
 * receive them, never a trash folder — even one whose name mentions an archive.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  getMessages: vi.fn(),
  getFolders: vi.fn(),
  bulkUpdateMessages: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));

import { POST } from '@/app/api/mail/archive/route';

/**
 * Builds a POST request for the archive route.
 *
 * Args:
 *   body: JSON payload of the request.
 *
 * Returns:
 *   The request the route handler receives.
 */
function archiveRequest(body: Record<string, unknown>) {
  return new NextRequest('https://app.example.test/api/mail/archive', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Builds a message old enough for every archive request made here.
 *
 * Args:
 *   id: Message id to report.
 *
 * Returns:
 *   A message listed a month ago.
 */
function oldMessage(id: string) {
  return {
    id,
    subject: 'Old newsletter',
    from: { name: 'Sender', email: 'sender@example.test' },
    to: [{ name: 'User', email: 'user@example.test' }],
    date: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    preview: '',
    unread: false,
    starred: false,
  };
}

/** A trash folder whose name alone would pass for an archive folder. */
const TRASH = { id: 'trash-1', name: 'Archived Trash', role: 'trash', unreadCount: 0 };
/** An archive folder whose name says nothing about archiving. */
const ARCHIVE = { id: 'archive-1', name: 'Архив', role: 'archive', unreadCount: 0 };

describe('mail archive route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.getMessages.mockResolvedValue({ messages: [oldMessage('msg-1')] });
    mocks.bulkUpdateMessages.mockResolvedValue(undefined);
    mocks.getMailProviderForAccount.mockReturnValue({
      getMessages: mocks.getMessages,
      getFolders: mocks.getFolders,
      bulkUpdateMessages: mocks.bulkUpdateMessages,
    });
  });

  it('moves messages into the archive folder even when trash is listed first', async () => {
    mocks.getFolders.mockResolvedValue([TRASH, ARCHIVE]);

    const response = await POST(archiveRequest({ folderId: 'inbox-1', days: 7 }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ archived: 1 });
    expect(mocks.bulkUpdateMessages).toHaveBeenCalledWith('account-1', {
      ids: ['msg-1'],
      action: 'move',
      payload: { folderId: 'archive-1' },
    });
  });

  it('recognises the archive folder by name when the server reports no role', async () => {
    mocks.getFolders.mockResolvedValue([
      TRASH,
      { id: 'archive-name-1', name: 'Archive 2024', role: 'custom', unreadCount: 0 },
    ]);

    await POST(archiveRequest({ folderId: 'inbox-1', days: 7 }));

    expect(mocks.bulkUpdateMessages).toHaveBeenCalledWith('account-1', {
      ids: ['msg-1'],
      action: 'move',
      payload: { folderId: 'archive-name-1' },
    });
  });

  it('refuses to archive into trash when the account has no archive folder', async () => {
    mocks.getFolders.mockResolvedValue([TRASH]);

    const response = await POST(archiveRequest({ folderId: 'inbox-1', days: 7 }));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Archive folder not found' });
    expect(mocks.bulkUpdateMessages).not.toHaveBeenCalled();
  });
});
