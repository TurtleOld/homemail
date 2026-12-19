import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { UnsupportedFilterError } from '@/providers/stalwart-jmap/jmap-client';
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

/**
 * Builds a listing email for the given id.
 *
 * Args:
 *   id: Id of the message.
 *
 * Returns:
 *   The email object of a listing page.
 */
function listingEmail(id: string) {
  return {
    id,
    threadId: `${id}-thread`,
    from: [{ email: 'sender@example.test' }],
    to: [],
    subject: 'subject',
    receivedAt: '2026-11-20T10:00:00Z',
    keywords: {},
  };
}

describe('StalwartJMAPProvider getMessages search filters', () => {
  it('sends a repeated field of an OR search as a JMAP operator', async () => {
    const listEmails = vi.fn().mockResolvedValue({
      ids: ['message-1', 'message-2'],
      position: 0,
      emails: [listingEmail('message-1'), listingEmail('message-2')],
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
    });

    const result = await provider.getMessages('login@example.test', 'inbox-1', {
      messageFilter: OR_SEARCH,
    });

    expect(result.messages.map((message) => message.id)).toEqual(['message-1', 'message-2']);
    expect(listEmails.mock.calls[0][1].filter).toEqual({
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

  it('resolves a negated folder role and keeps the listed folder in scope', async () => {
    const listEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, emails: [] });
    const getMailboxes = vi.fn().mockResolvedValue([
      { id: 'inbox-1', role: 'inbox', name: 'Inbox' },
      { id: 'spam-1', role: 'junk', name: 'Spam' },
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      getMailboxes,
    });

    await provider.getMessages('login@example.test', 'inbox-1', {
      messageFilter: {
        filterGroup: {
          logic: 'AND',
          conditions: [{ field: 'folder', operator: 'notIn', value: 'spam' }],
        },
      },
    });

    expect(getMailboxes).toHaveBeenCalledWith('jmap-account');
    expect(listEmails.mock.calls[0][1].filter).toEqual({
      inMailbox: 'inbox-1',
      inMailboxOtherThan: ['spam-1'],
    });
  });

  it('resolves a folder name in a folder predicate to its mailbox id', async () => {
    const listEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, emails: [] });
    const getMailboxes = vi.fn().mockResolvedValue([
      { id: 'inbox-1', role: 'inbox', name: 'Inbox' },
      { id: 'projects-1', role: null, name: 'Projects' },
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      getMailboxes,
    });

    await provider.getMessages('login@example.test', 'inbox-1', {
      messageFilter: {
        filterGroup: {
          logic: 'AND',
          conditions: [{ field: 'folder', operator: 'notIn', value: 'Projects' }],
        },
      },
    });

    expect(listEmails.mock.calls[0][1].filter).toEqual({
      inMailbox: 'inbox-1',
      inMailboxOtherThan: ['projects-1'],
    });
  });

  it('prefers the system role mailbox over a custom folder with the same name', async () => {
    const listEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, emails: [] });
    const getMailboxes = vi.fn().mockResolvedValue([
      { id: 'inbox-1', role: 'inbox', name: 'Inbox' },
      { id: 'custom-spam-1', role: null, name: 'Spam' },
      { id: 'junk-1', role: 'junk', name: 'Junk' },
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      getMailboxes,
    });

    await provider.getMessages('login@example.test', 'inbox-1', {
      messageFilter: {
        filterGroup: {
          logic: 'AND',
          conditions: [{ field: 'folder', operator: 'notIn', value: 'spam' }],
        },
      },
    });

    expect(listEmails.mock.calls[0][1].filter).toEqual({
      inMailbox: 'inbox-1',
      inMailboxOtherThan: ['junk-1'],
    });
  });

  it('does not replace a compound search with a mailbox-wide quick filter scan', async () => {
    const listEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, emails: [] });
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0 });
    const getEmails = vi.fn().mockResolvedValue([]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      queryEmails,
      getEmails,
    });

    const result = await provider.getMessages('login@example.test', 'inbox-1', {
      messageFilter: OR_SEARCH,
    });

    expect(result.messages).toEqual([]);
    expect(listEmails).toHaveBeenCalledTimes(1);
    expect(queryEmails).not.toHaveBeenCalled();
    expect(getEmails).not.toHaveBeenCalled();
  });

  it('falls back to client-side filtering when the server rejects a quick filter', async () => {
    const listEmails = vi.fn().mockRejectedValue(new UnsupportedFilterError());
    const queryEmails = vi
      .fn()
      .mockResolvedValue({ ids: ['message-1', 'message-2'], position: 0 });
    const getEmails = vi.fn(async (ids: string[], options?: { properties?: string[] }) => {
      if (options?.properties?.join(',') === 'id,hasAttachment,keywords') {
        return [
          { id: 'message-1', hasAttachment: false, keywords: {} },
          { id: 'message-2', hasAttachment: false, keywords: { $seen: true } },
        ];
      }
      return ids.map(listingEmail);
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      queryEmails,
      getEmails,
    });

    const result = await provider.getMessages('login@example.test', 'inbox-1', {
      messageFilter: { quickFilter: 'unread' },
    });

    expect(listEmails).toHaveBeenCalledTimes(1);
    expect(queryEmails).toHaveBeenCalledTimes(1);
    expect(result.messages.map((message) => message.id)).toEqual(['message-1']);
  });

  it('does not fall back when the server checked more than one keyword', async () => {
    const listEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, emails: [] });
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0 });
    const getEmails = vi.fn().mockResolvedValue([]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      queryEmails,
      getEmails,
    });

    const result = await provider.getMessages('login@example.test', 'inbox-1', {
      filter: 'starred',
      messageFilter: { quickFilter: 'read' },
    });

    expect(result.messages).toEqual([]);
    expect(listEmails).toHaveBeenCalledTimes(1);
    expect(queryEmails).not.toHaveBeenCalled();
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
      return ids.map(listingEmail);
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
