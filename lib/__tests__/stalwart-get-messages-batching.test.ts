/**
 * Request shape of the Stalwart folder listing.
 *
 * A page of the listing has to travel in one JMAP request, a quick filter the
 * server evaluated stays authoritative when it matches nothing, and the
 * client-side scan only runs when the server reports that it cannot evaluate
 * the filter.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { UnsupportedFilterError } from '@/providers/stalwart-jmap/jmap-client';

const SESSION = {
  primaryAccounts: { mail: 'account-1' },
  accounts: { 'account-1': {} },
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
function providerWithClient(client: Record<string, unknown>) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  return provider;
}

/**
 * Builds one email as the listing returns it.
 *
 * Args:
 *   id: Id of the message.
 *   keywords: Keywords the server reports, empty for an unread message.
 *
 * Returns:
 *   The email object.
 */
function email(id: string, keywords: Record<string, boolean> = {}) {
  return {
    id,
    threadId: `${id}-thread`,
    from: [{ email: 'sender@example.test' }],
    to: [],
    subject: 'subject',
    receivedAt: '2026-11-20T10:00:00Z',
    keywords,
  };
}

describe('StalwartJMAPProvider listing requests', () => {
  it('reads a page with one query-with-get call', async () => {
    const listEmails = vi.fn().mockResolvedValue({
      ids: ['message-2', 'message-1'],
      position: 0,
      total: 2,
      emails: [email('message-2'), email('message-1')],
    });
    const queryEmails = vi.fn();
    const getEmails = vi.fn();
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      queryEmails,
      getEmails,
    });

    const result = await provider.getMessages('account-1', 'inbox-1', { limit: 50 });

    expect(listEmails).toHaveBeenCalledTimes(1);
    expect(queryEmails).not.toHaveBeenCalled();
    expect(getEmails).not.toHaveBeenCalled();
    expect(result.messages.map((message) => message.id)).toEqual(['message-2', 'message-1']);
  });

  it('asks for the full listing fields by default and no body structure for a lightweight sample', async () => {
    const listEmails = vi.fn().mockResolvedValue({
      ids: ['message-1'],
      position: 0,
      total: 1,
      emails: [email('message-1')],
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
    });

    await provider.getMessages('account-1', 'inbox-1', {});
    await provider.getMessages('account-1', 'inbox-1', { lightweight: true });

    const fullProperties: string[] = listEmails.mock.calls[0][1].properties;
    const lightProperties: string[] = listEmails.mock.calls[1][1].properties;
    expect(fullProperties).toEqual(expect.arrayContaining(['bodyStructure', 'preview']));
    expect(lightProperties).not.toContain('bodyStructure');
    expect(lightProperties).not.toContain('preview');
    expect(lightProperties).toEqual(expect.arrayContaining(['id', 'from', 'receivedAt']));
  });

  it('keeps a legitimately empty quick filter instead of scanning the mailbox', async () => {
    const listEmails = vi.fn().mockResolvedValue({
      ids: [],
      position: 0,
      total: 0,
      emails: [],
    });
    const queryEmails = vi.fn();
    const getEmails = vi.fn();
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      queryEmails,
      getEmails,
    });

    const result = await provider.getMessages('account-1', 'inbox-1', {
      filter: 'unread',
      messageFilter: { quickFilter: 'unread' },
    });

    expect(result.messages).toEqual([]);
    expect(listEmails).toHaveBeenCalledTimes(1);
    expect(queryEmails).not.toHaveBeenCalled();
    expect(getEmails).not.toHaveBeenCalled();
  });

  it('falls back to a client-side scan only when the server cannot evaluate the filter', async () => {
    const listEmails = vi.fn().mockRejectedValue(new UnsupportedFilterError('not supported'));
    const queryEmails = vi
      .fn()
      .mockResolvedValue({ ids: ['message-2', 'message-1'], position: 0, total: 2 });
    const getEmails = vi.fn(async (ids: string[], options?: { properties?: string[] }) => {
      if (options?.properties?.join(',') === 'id,hasAttachment,keywords') {
        return ids.map((id) => ({
          id,
          hasAttachment: false,
          keywords: id === 'message-1' ? {} : { $seen: true },
        }));
      }
      return ids.map((id) => email(id));
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      queryEmails,
      getEmails,
    });

    const result = await provider.getMessages('account-1', 'inbox-1', {
      messageFilter: { quickFilter: 'unread' },
    });

    expect(listEmails).toHaveBeenCalledTimes(1);
    expect(result.messages.map((message) => message.id)).toEqual(['message-1']);
  });
});
