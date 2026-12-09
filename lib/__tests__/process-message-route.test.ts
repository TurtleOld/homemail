/**
 * The manual process-message endpoint must act on the mailboxes the server
 * reports, never on the folder the caller happens to send.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMessage: vi.fn(),
  getFolders: vi.fn(),
  processNewMessage: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: () => ({ getMessage: mocks.getMessage, getFolders: mocks.getFolders }),
}));
vi.mock('@/lib/process-new-message', () => ({ processNewMessage: mocks.processNewMessage }));

import { POST } from '@/app/api/mail/filters/rules/process-message/route';

/**
 * Builds a request to the endpoint.
 *
 * Args:
 *   body: JSON body of the request.
 *
 * Returns:
 *   The request handed to the route.
 */
function post(body: unknown): NextRequest {
  return new NextRequest('https://app.example.test/api/mail/filters/rules/process-message', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Builds a message detail as the provider returns it.
 *
 * Args:
 *   overrides: Fields to change on the message.
 *
 * Returns:
 *   The message detail.
 */
function message(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg-1',
    from: { email: 'sender@example.test', name: 'Sender' },
    to: [{ email: 'me@example.test' }],
    subject: 'Hello',
    date: new Date('2026-01-01T00:00:00.000Z'),
    body: { text: 'Hello' },
    attachments: [],
    flags: { unread: false, starred: false, important: false, hasAttachments: false },
    ...overrides,
  };
}

describe('POST /api/mail/filters/rules/process-message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.processNewMessage.mockResolvedValue(undefined);
    mocks.getFolders.mockResolvedValue([
      { id: 'mailbox-inbox', name: 'Inbox', role: 'inbox', unreadCount: 0 },
      { id: 'mailbox-trash', name: 'Trash', role: 'trash', unreadCount: 0 },
    ]);
  });

  it('uses the mailbox the server reports instead of the folder in the request', async () => {
    mocks.getMessage.mockResolvedValue(message({ folderIds: ['mailbox-inbox'] }));

    await POST(post({ messageId: 'msg-1', folderId: 'mailbox-elsewhere' }));

    expect(mocks.processNewMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'msg-1' }),
      'account-1',
      'mailbox-inbox',
      expect.anything()
    );
  });

  it('skips a message that also sits in a system folder', async () => {
    mocks.getMessage.mockResolvedValue(message({ folderIds: ['mailbox-inbox', 'mailbox-trash'] }));

    const response = await POST(post({ messageId: 'msg-1', folderId: 'mailbox-inbox' }));

    expect(mocks.processNewMessage).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({ success: true, skipped: true });
  });

  it('skips a message whose folder is unknown instead of assuming the inbox', async () => {
    mocks.getMessage.mockResolvedValue(message());

    const response = await POST(post({ messageId: 'msg-1', folderId: 'mailbox-inbox' }));

    expect(mocks.processNewMessage).not.toHaveBeenCalled();
    expect(response.status).toBe(400);
  });
});
