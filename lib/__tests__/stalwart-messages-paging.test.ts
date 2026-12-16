/**
 * Listing behaviour of the Stalwart provider when the server ignores a filter.
 *
 * A quick filter the server cannot evaluate is applied here instead. The rest
 * of the listing has to stay consistent with that: later pages continue the
 * same scan, the search text keeps applying next to the quick filter, and the
 * ids a select-all collects are the ids the listing shows.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { UnsupportedFilterError } from '@/providers/stalwart-jmap/jmap-client';

const SESSION = {
  primaryAccounts: { mail: 'jmap-account' },
  accounts: { 'jmap-account': {} },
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
 * Builds one message as `Email/query` and `Email/get` return it.
 *
 * Args:
 *   id: Id of the message.
 *   unread: Whether the message carries no `$seen` keyword.
 *
 * Returns:
 *   The email object.
 */
function email(id: string, unread: boolean) {
  return {
    id,
    threadId: id,
    mailboxIds: { 'inbox-1': true },
    keywords: unread ? {} : { $seen: true },
    size: 10,
    receivedAt: '2026-07-18T10:00:00Z',
    hasAttachment: false,
    from: [{ email: 'sender@example.test' }],
    to: [{ email: 'recipient@example.test' }],
    subject: `subject of ${id}`,
  };
}

describe('StalwartJMAPProvider listing with a client-side quick filter', () => {
  it('continues the scan on the next page instead of asking the server again', async () => {
    const emails = Array.from({ length: 120 }, (_, index) => email(`message-${index + 1}`, index % 2 === 0));
    const unreadIds = emails.filter((item) => item.keywords.$seen !== true).map((item) => item.id);

    const listEmails = vi.fn().mockRejectedValue(new UnsupportedFilterError('not supported'));
    const queryEmails = vi
      .fn()
      .mockResolvedValue({ ids: emails.map((item) => item.id), position: 0, total: emails.length });
    const getEmails = vi.fn().mockImplementation(async (ids: string[]) => {
      const byId = new Map(emails.map((item) => [item.id, item]));
      return ids.map((id) => byId.get(id));
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      queryEmails,
      getEmails,
    });

    const firstPage = await provider.getMessages('account-1', 'inbox-1', {
      limit: 50,
      filter: 'unread',
    });

    // The server refused the filter, which is what starts the scan.
    expect(listEmails.mock.calls[0][1].filter).toEqual({ inMailbox: 'inbox-1', notKeyword: '$seen' });

    expect(firstPage.messages.map((message) => message.id)).toEqual(unreadIds.slice(0, 50));
    expect(firstPage.nextCursor).toBeDefined();

    const serverQueriesAfterFirstPage = queryEmails.mock.calls.length;

    const secondPage = await provider.getMessages('account-1', 'inbox-1', {
      limit: 50,
      filter: 'unread',
      cursor: firstPage.nextCursor!,
    });

    expect(secondPage.messages.map((message) => message.id)).toEqual(unreadIds.slice(50));
    expect(secondPage.nextCursor).toBeUndefined();

    // The next page rescans the mailbox instead of trusting the server filter,
    // which the server refused.
    const laterFilters = queryEmails.mock.calls
      .slice(serverQueriesAfterFirstPage)
      .map((call) => call[1].filter);
    expect(laterFilters.every((filter) => filter.notKeyword === undefined)).toBe(true);
    expect(listEmails).toHaveBeenCalledTimes(1);
  });

  it('collects exactly the ids the listing pages through', async () => {
    const emails = Array.from({ length: 120 }, (_, index) => email(`message-${index + 1}`, index % 2 === 0));
    const unreadIds = emails.filter((item) => item.keywords.$seen !== true).map((item) => item.id);

    const listEmails = vi.fn().mockRejectedValue(new UnsupportedFilterError('not supported'));
    const queryEmails = vi.fn().mockImplementation(async (_mailboxId: string, options: any) => {
      if (options.filter?.notKeyword) {
        throw new UnsupportedFilterError('not supported');
      }
      return { ids: emails.map((item) => item.id), position: 0, total: emails.length };
    });
    const getEmails = vi.fn().mockImplementation(async (ids: string[]) => {
      const byId = new Map(emails.map((item) => [item.id, item]));
      return ids.map((id) => byId.get(id));
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      queryEmails,
      getEmails,
    });

    const listed: string[] = [];
    let cursor: string | undefined;

    do {
      const page = await provider.getMessages('account-1', 'inbox-1', {
        limit: 50,
        filter: 'unread',
        cursor,
      });
      listed.push(...page.messages.map((message) => message.id));
      cursor = page.nextCursor;
    } while (cursor);

    expect(listed).toEqual(unreadIds);
    expect(await provider.getMessageIds('account-1', 'inbox-1', { filter: 'unread' })).toEqual(
      unreadIds
    );
  });
});

describe('StalwartJMAPProvider filtering with search text and a quick filter', () => {
  it('keeps the search text next to the quick filter', async () => {
    const listEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, emails: [] });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      queryEmails: vi.fn(),
      getEmails: vi.fn().mockResolvedValue([]),
    });

    await provider.getMessages('account-1', 'inbox-1', {
      q: 'quarterly report',
      messageFilter: { quickFilter: 'unread' },
    });

    expect(listEmails.mock.calls[0]![1].filter).toEqual({
      operator: 'AND',
      conditions: [
        { inMailbox: 'inbox-1', notKeyword: '$seen' },
        {
          operator: 'OR',
          conditions: [
            { from: 'quarterly report' },
            { to: 'quarterly report' },
            { subject: 'quarterly report' },
            { body: 'quarterly report' },
          ],
        },
      ],
    });

    // The empty answer is final: widening would hand unrelated messages over.
    expect(listEmails).toHaveBeenCalledTimes(1);
  });

  it('sends the same filter for the listing and for a select-all', async () => {
    const listEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, emails: [] });
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, total: 0 });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      queryEmails,
      getEmails: vi.fn().mockResolvedValue([]),
    });

    const options = {
      q: 'quarterly report',
      messageFilter: { quickFilter: 'unread' as const },
    };

    await provider.getMessages('account-1', 'inbox-1', options);
    await provider.getMessageIds('account-1', 'inbox-1', options);

    expect(listEmails.mock.calls[0]![1].filter).toEqual(queryEmails.mock.calls[0]![1].filter);
  });
});
