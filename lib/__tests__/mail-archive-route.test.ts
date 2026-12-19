/**
 * Behaviour of the archive route.
 *
 * The route walks the folder page by page with a server-side date filter and
 * hands the ids to the provider's archive action, which owns the archive
 * folder lookup and creation.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  getMessages: vi.fn(),
  bulkUpdateMessages: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));

import { POST } from '@/app/api/mail/archive/route';
import { ArchiveFolderUnavailableError } from '@/providers/stalwart-jmap/stalwart-provider';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-20T12:00:00.000Z').getTime();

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
 * Reads the date condition the route sends to the provider.
 *
 * Args:
 *   call: Call to the provider's getMessages method.
 *
 * Returns:
 *   The condition of the server-side date filter.
 */
function dateConditionOf(call: unknown[]): Record<string, unknown> {
  const options = call[2] as {
    messageFilter: { filterGroup: { conditions: Array<Record<string, unknown>> } };
  };
  return options.messageFilter.filterGroup.conditions[0];
}

describe('mail archive route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.bulkUpdateMessages.mockResolvedValue(undefined);
    mocks.getMailProviderForAccount.mockReturnValue({
      getMessages: mocks.getMessages,
      bulkUpdateMessages: mocks.bulkUpdateMessages,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('walks every page with a server-side before date filter and archives the matches', async () => {
    mocks.getMessages
      .mockResolvedValueOnce({ messages: [{ id: 'msg-1' }], nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({ messages: [{ id: 'msg-2' }] });

    const response = await POST(archiveRequest({ folderId: 'inbox', days: 7 }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ archived: 2 });
    expect(mocks.getMessages).toHaveBeenCalledTimes(2);
    expect(mocks.getMessages.mock.calls[0][1]).toBe('inbox');
    expect(mocks.getMessages.mock.calls[0][2].cursor).toBeUndefined();
    expect(mocks.getMessages.mock.calls[1][2].cursor).toBe('cursor-1');

    const condition = dateConditionOf(mocks.getMessages.mock.calls[0]);
    expect(condition).toEqual({
      field: 'date',
      operator: 'lt',
      value: new Date(Math.floor((NOW - 7 * DAY_MS) / 1000) * 1000).toISOString(),
    });
    expect(mocks.bulkUpdateMessages).toHaveBeenCalledWith('account-1', {
      ids: ['msg-1', 'msg-2'],
      action: 'archive',
      payload: { sourceFolderId: 'inbox' },
    });
  });

  it('passes the selected custom folder and does not archive it twice', async () => {
    mocks.getMessages
      .mockResolvedValueOnce({ messages: [{ id: 'msg-1' }] })
      .mockResolvedValueOnce({ messages: [] });

    const first = await POST(archiveRequest({ folderId: 'projects-1', days: 7 }));
    const second = await POST(archiveRequest({ folderId: 'projects-1', days: 7 }));

    expect(await first.json()).toEqual({ archived: 1 });
    expect(await second.json()).toEqual({
      archived: 0,
      message: 'No messages to archive',
    });
    expect(mocks.bulkUpdateMessages).toHaveBeenCalledTimes(1);
    expect(mocks.bulkUpdateMessages).toHaveBeenCalledWith('account-1', {
      ids: ['msg-1'],
      action: 'archive',
      payload: { sourceFolderId: 'projects-1' },
    });
  });

  it('reports nothing archived when the folder has no matching messages', async () => {
    mocks.getMessages.mockResolvedValue({ messages: [] });

    const response = await POST(archiveRequest({ folderId: 'inbox', days: 7 }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      archived: 0,
      message: 'No messages to archive',
    });
    expect(mocks.bulkUpdateMessages).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON with 400', async () => {
    const response = await POST(
      new NextRequest('https://app.example.test/api/mail/archive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-json',
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('reports an archive folder the provider cannot create', async () => {
    mocks.getMessages.mockResolvedValueOnce({ messages: [{ id: 'msg-1' }] });
    mocks.bulkUpdateMessages.mockRejectedValue(new ArchiveFolderUnavailableError());

    const response = await POST(archiveRequest({ folderId: 'inbox', days: 7 }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Archive folder unavailable',
      message: 'Archive folder is missing and could not be created; no messages were archived',
      code: 'archive_folder_unavailable',
    });
  });
});
