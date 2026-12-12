import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import type { MessageFilter } from '@/lib/types';

const SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  accounts: { 'login@example.test': {} },
};

const OR_SEARCH: MessageFilter = {
  quickFilter: 'unread',
  filterGroup: {
    logic: 'OR',
    conditions: [
      { field: 'from', operator: 'contains', value: 'alice@example.test' },
      { field: 'from', operator: 'contains', value: 'bob@example.test' },
    ],
  },
};

/**
 * Builds a provider whose JMAP client is the given mock.
 *
 * Args:
 *   client: Mock standing in for the JMAP client of the account.
 *
 * Returns:
 *   A provider that talks to that client.
 */
function providerWithClient(client: unknown) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  return provider;
}

describe('StalwartJMAPProvider getMessages search filters', () => {
  it('sends a repeated field of an OR search as a JMAP operator', async () => {
    const queryEmails = vi
      .fn()
      .mockResolvedValue({ ids: ['message-1', 'message-2'], position: 0 });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      queryEmails,
      getEmails: vi.fn().mockResolvedValue([
        {
          id: 'message-1',
          threadId: 'thread-1',
          from: [{ email: 'alice@example.test' }],
          to: [],
          subject: 'one',
          receivedAt: '2026-11-20T10:00:00Z',
          keywords: {},
        },
        {
          id: 'message-2',
          threadId: 'thread-2',
          from: [{ email: 'bob@example.test' }],
          to: [],
          subject: 'two',
          receivedAt: '2026-11-21T10:00:00Z',
          keywords: {},
        },
      ]),
    });

    const result = await provider.getMessages('login@example.test', 'inbox-1', {
      messageFilter: OR_SEARCH,
    });

    expect(result.messages.map((message) => message.id)).toEqual(['message-1', 'message-2']);
    expect(queryEmails.mock.calls[0][1].filter).toEqual({
      operator: 'AND',
      conditions: [
        { notKeyword: '$seen' },
        {
          operator: 'OR',
          conditions: [
            { from: 'alice@example.test', inMailbox: 'inbox-1' },
            { from: 'bob@example.test', inMailbox: 'inbox-1' },
          ],
        },
      ],
    });
  });

  it('does not replace a compound search with a mailbox-wide quick filter scan', async () => {
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0 });
    const getEmails = vi.fn().mockResolvedValue([]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      queryEmails,
      getEmails,
    });

    const result = await provider.getMessages('login@example.test', 'inbox-1', {
      messageFilter: OR_SEARCH,
    });

    expect(result.messages).toEqual([]);
    expect(queryEmails).toHaveBeenCalledTimes(1);
    expect(getEmails).not.toHaveBeenCalled();
  });

  it('still falls back to client-side filtering for a quick filter alone', async () => {
    const queryEmails = vi
      .fn()
      .mockResolvedValueOnce({ ids: [], position: 0 })
      .mockResolvedValueOnce({ ids: ['message-1', 'message-2'], position: 0 });
    const getEmails = vi.fn(async (ids: string[], options?: { properties?: string[] }) => {
      if (options?.properties?.join(',') === 'id,hasAttachment,keywords') {
        return [
          { id: 'message-1', hasAttachment: false, keywords: {} },
          { id: 'message-2', hasAttachment: false, keywords: { $seen: true } },
        ];
      }
      return ids.map((id) => ({
        id,
        threadId: `${id}-thread`,
        from: [{ email: 'sender@example.test' }],
        to: [],
        subject: 'subject',
        receivedAt: '2026-11-20T10:00:00Z',
        keywords: {},
      }));
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      queryEmails,
      getEmails,
    });

    const result = await provider.getMessages('login@example.test', 'inbox-1', {
      messageFilter: { quickFilter: 'unread' },
    });

    expect(queryEmails).toHaveBeenCalledTimes(2);
    expect(result.messages.map((message) => message.id)).toEqual(['message-1']);
  });

  it('does not fall back when the server checked more than one keyword', async () => {
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0 });
    const getEmails = vi.fn().mockResolvedValue([]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      queryEmails,
      getEmails,
    });

    const result = await provider.getMessages('login@example.test', 'inbox-1', {
      filter: 'starred',
      messageFilter: { quickFilter: 'read' },
    });

    expect(result.messages).toEqual([]);
    expect(queryEmails).toHaveBeenCalledTimes(1);
    expect(getEmails).not.toHaveBeenCalled();
  });

  it('honors the cursor when slicing fallback results', async () => {
    const queryEmails = vi
      .fn()
      .mockResolvedValue({ ids: ['message-1', 'message-2', 'message-3'], position: 0 });
    const getEmails = vi.fn(async (ids: string[], options?: { properties?: string[] }) => {
      if (options?.properties?.join(',') === 'id,hasAttachment,keywords') {
        return ids.map((id) => ({ id, hasAttachment: false, keywords: {} }));
      }
      return ids.map((id) => ({
        id,
        threadId: `${id}-thread`,
        from: [{ email: 'sender@example.test' }],
        to: [],
        subject: 'subject',
        receivedAt: '2026-11-20T10:00:00Z',
        keywords: {},
      }));
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      queryEmails,
      getEmails,
    });
    // The first fallback page reported where its scan resumes, so this page is
    // one slice of the scanned ids rather than a server position.
    const cursor = Buffer.from(
      JSON.stringify({ position: 1, clientFilterOffset: 1, folderId: 'inbox-1' })
    ).toString('base64url');

    const result = await provider.getMessages('login@example.test', 'inbox-1', {
      limit: 1,
      cursor,
      messageFilter: { quickFilter: 'unread' },
    });

    expect(result.messages.map((message) => message.id)).toEqual(['message-2']);
    expect(result.nextCursor).toBeDefined();
  });
});
