/**
 * Behaviour of the bulk message action route.
 *
 * Covers the answer to an archive request the account cannot serve: the client
 * has to see why nothing was archived instead of a bare server error.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  bulkUpdateMessages: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));

import { POST } from '@/app/api/mail/messages/bulk/route';
import {
  ArchiveFolderUnavailableError,
  SpamFolderUnavailableError,
} from '@/providers/stalwart-jmap/stalwart-provider';

/**
 * Builds a POST request for the bulk action route.
 *
 * Args:
 *   body: JSON payload of the request.
 *
 * Returns:
 *   The request the route handler receives.
 */
function bulkRequest(body: Record<string, unknown>) {
  return new NextRequest('https://app.example.test/api/mail/messages/bulk', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
    body: JSON.stringify(body),
  });
}

describe('bulk message route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.bulkUpdateMessages.mockResolvedValue(undefined);
    mocks.getMailProviderForAccount.mockReturnValue({
      bulkUpdateMessages: mocks.bulkUpdateMessages,
    });
  });

  it('reports an archive folder the account does not have', async () => {
    mocks.bulkUpdateMessages.mockRejectedValue(new ArchiveFolderUnavailableError());

    const response = await POST(bulkRequest({ ids: ['msg-1'], action: 'archive' }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Archive folder unavailable',
      message: 'Archive folder is missing and could not be created; no messages were archived',
      code: 'archive_folder_unavailable',
    });
  });

  it('reports a spam folder the account does not have', async () => {
    mocks.bulkUpdateMessages.mockRejectedValue(new SpamFolderUnavailableError());

    const response = await POST(bulkRequest({ ids: ['msg-1'], action: 'spam' }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Spam folder unavailable',
      message: 'Spam folder is missing; no messages were moved to spam',
      code: 'spam_folder_unavailable',
    });
  });

  it('applies the not-spam action', async () => {
    const response = await POST(
      bulkRequest({
        ids: ['msg-1'],
        action: 'notSpam',
        payload: { sourceFolderId: 'spam-1' },
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.bulkUpdateMessages).toHaveBeenCalledWith('account-1', {
      ids: ['msg-1'],
      action: 'notSpam',
      payload: { sourceFolderId: 'spam-1' },
    });
  });

  it('applies a flag action', async () => {
    const response = await POST(bulkRequest({ ids: ['msg-1'], action: 'markRead' }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(mocks.bulkUpdateMessages).toHaveBeenCalledWith('account-1', {
      ids: ['msg-1'],
      action: 'markRead',
    });
  });

  it('moves messages into the folder the request names', async () => {
    const response = await POST(
      bulkRequest({ ids: ['msg-1'], action: 'move', payload: { folderId: 'archive-id' } })
    );

    expect(response.status).toBe(200);
    expect(mocks.bulkUpdateMessages).toHaveBeenCalledWith('account-1', {
      ids: ['msg-1'],
      action: 'move',
      payload: { folderId: 'archive-id' },
    });
  });

  it('refuses a move without a destination folder', async () => {
    const response = await POST(bulkRequest({ ids: ['msg-1'], action: 'move' }));

    expect(response.status).toBe(400);
    expect(mocks.bulkUpdateMessages).not.toHaveBeenCalled();
  });

  it('refuses a move into an empty destination folder id', async () => {
    const response = await POST(
      bulkRequest({ ids: ['msg-1'], action: 'move', payload: { folderId: '  ' } })
    );

    expect(response.status).toBe(400);
    expect(mocks.bulkUpdateMessages).not.toHaveBeenCalled();
  });
});
