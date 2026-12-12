/**
 * Behaviour of the select-all route.
 *
 * Selecting every message of a folder needs the message ids, so the route asks
 * the provider for ids alone instead of paging full message lists, and a
 * structured query such as `from:a OR from:b` is parsed into a message filter
 * before the ids are resolved.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  getMessageIds: vi.fn(),
  getMessages: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));

import { GET } from '@/app/api/mail/messages/selection/route';

/**
 * Builds a select-all request.
 *
 * Args:
 *   query: Query string of the request.
 *
 * Returns:
 *   The request the mail workspace sends before a bulk action.
 */
function request(query: string) {
  return new NextRequest(`https://app.example.test/api/mail/messages/selection${query}`);
}

describe('message selection route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'current-account' });
    mocks.getMessageIds.mockResolvedValue(['message-1', 'message-2']);
    mocks.getMailProviderForAccount.mockReturnValue({
      getMessageIds: mocks.getMessageIds,
      getMessages: mocks.getMessages,
    });
  });

  it('requires an authenticated session', async () => {
    mocks.getSession.mockResolvedValue(null);

    const response = await GET(request('?folderId=inbox-1'));

    expect(response.status).toBe(401);
    expect(mocks.getMessageIds).not.toHaveBeenCalled();
  });

  it('collects ids from the provider without reading message lists', async () => {
    const response = await GET(request('?folderId=inbox-1&q=report'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ids: ['message-1', 'message-2'], total: 2 });
    expect(mocks.getMessageIds).toHaveBeenCalledWith('current-account', 'inbox-1', {
      q: 'report',
      messageFilter: undefined,
    });
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('passes a parsed message filter through to the provider', async () => {
    const messageFilter = { quickFilter: 'unread' };

    await GET(
      request(
        `?folderId=inbox-1&messageFilter=${encodeURIComponent(JSON.stringify(messageFilter))}`
      )
    );

    expect(mocks.getMessageIds).toHaveBeenCalledWith('current-account', 'inbox-1', {
      q: undefined,
      messageFilter,
    });
  });

  it('rejects a request without a folder', async () => {
    const response = await GET(request(''));

    expect(response.status).toBe(400);
    expect(mocks.getMessageIds).not.toHaveBeenCalled();
  });

  it('keeps plain words as a text search', async () => {
    await GET(request('?folderId=inbox-1&q=invoice'));

    expect(mocks.getMessageIds).toHaveBeenCalledWith(
      'current-account',
      'inbox-1',
      expect.objectContaining({ q: 'invoice', messageFilter: undefined })
    );
  });

  it('selects through a structured query instead of searching it as text', async () => {
    await GET(
      request(
        '?folderId=inbox-1&q=from%3Aalice%40example.test%20OR%20from%3Abob%40example.test'
      )
    );

    expect(mocks.getMessageIds).toHaveBeenCalledWith(
      'current-account',
      'inbox-1',
      expect.objectContaining({
        q: undefined,
        messageFilter: expect.objectContaining({
          filterGroup: expect.objectContaining({ logic: 'OR' }),
        }),
      })
    );
  });
});
