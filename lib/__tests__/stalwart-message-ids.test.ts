/**
 * Id listing of the Stalwart provider.
 *
 * Collecting the ids of a folder is a query, not a read: nothing the listing
 * does may pull message bodies or structures down just to learn which messages
 * a folder holds.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { UnsupportedFilterError } from '@/providers/stalwart-jmap/jmap-client';

function withClient(provider: StalwartJMAPProvider, client: Record<string, unknown>) {
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue({
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'jmap-account' },
        capabilities: { 'urn:ietf:params:jmap:core': { maxObjectsInGet: 500 } },
        accounts: { 'jmap-account': {} },
      }),
      ...client,
    });
}

function range(prefix: string, from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, index) => `${prefix}${from + index}`);
}

describe('StalwartJMAPProvider.getMessageIds', () => {
  it('walks the query pages and returns ids only', async () => {
    const provider = new StalwartJMAPProvider();
    const firstPage = range('message-', 1, 500);
    const queryEmails = vi
      .fn()
      .mockResolvedValueOnce({ ids: firstPage, position: 0, total: 503 })
      .mockResolvedValueOnce({ ids: range('message-', 501, 503), position: 500, total: 503 });
    const getEmails = vi.fn();
    withClient(provider, { queryEmails, getEmails });

    const ids = await provider.getMessageIds('account-1', 'inbox-1');

    expect(ids).toEqual([...firstPage, ...range('message-', 501, 503)]);
    expect(queryEmails).toHaveBeenCalledTimes(2);
    expect(queryEmails.mock.calls[0]![0]).toBe('inbox-1');
    expect(queryEmails.mock.calls[0]![1]).toMatchObject({
      accountId: 'jmap-account',
      position: 0,
      limit: 500,
      filter: { inMailbox: 'inbox-1' },
    });
    expect(queryEmails.mock.calls[1]![1]).toMatchObject({ position: 500 });
    expect(getEmails).not.toHaveBeenCalled();
  });

  it('stops at an empty page', async () => {
    const provider = new StalwartJMAPProvider();
    const queryEmails = vi
      .fn()
      .mockResolvedValueOnce({ ids: ['message-1'], position: 0 })
      .mockResolvedValue({ ids: [], position: 1 });
    withClient(provider, { queryEmails });

    expect(await provider.getMessageIds('account-1', 'inbox-1')).toEqual(['message-1']);
    expect(queryEmails).toHaveBeenCalledTimes(2);
  });

  it('keeps reading while the server returns fewer ids than asked for', async () => {
    const provider = new StalwartJMAPProvider();
    const queryEmails = vi
      .fn()
      .mockResolvedValueOnce({ ids: ['message-1', 'message-2'], position: 0, total: 5 })
      .mockResolvedValueOnce({ ids: ['message-3', 'message-4'], position: 2, total: 5 })
      .mockResolvedValueOnce({ ids: ['message-5'], position: 4, total: 5 });
    withClient(provider, { queryEmails });

    const ids = await provider.getMessageIds('account-1', 'inbox-1');

    expect(ids).toEqual(['message-1', 'message-2', 'message-3', 'message-4', 'message-5']);
    expect(queryEmails).toHaveBeenCalledTimes(3);
  });

  it('keeps a message listed twice in one selection only once', async () => {
    const provider = new StalwartJMAPProvider();
    const queryEmails = vi
      .fn()
      .mockResolvedValueOnce({ ids: ['message-1', 'message-2'], position: 0, total: 3 })
      .mockResolvedValueOnce({ ids: ['message-2', 'message-3'], position: 2, total: 3 });
    withClient(provider, { queryEmails });

    expect(await provider.getMessageIds('account-1', 'inbox-1')).toEqual([
      'message-1',
      'message-2',
      'message-3',
    ]);
  });

  it('treats an empty answer as final when the filter has more than quick filters', async () => {
    const provider = new StalwartJMAPProvider();
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, total: 0 });
    const getEmails = vi.fn();
    withClient(provider, { queryEmails, getEmails });

    const ids = await provider.getMessageIds('account-1', 'inbox-1', {
      messageFilter: {
        quickFilter: 'unread',
        filterGroup: {
          logic: 'AND',
          conditions: [{ field: 'subject', operator: 'contains', value: 'no such subject' }],
        },
      },
    });

    // Widening here would hand unrelated unread messages to a bulk action.
    expect(ids).toEqual([]);
    expect(queryEmails.mock.calls[0]![1].filter).toEqual({
      inMailbox: 'inbox-1',
      notKeyword: '$seen',
      subject: 'no such subject',
    });
    expect(queryEmails).toHaveBeenCalledTimes(1);
    expect(getEmails).not.toHaveBeenCalled();
  });

  it('applies a quick filter the server rejected without reading message bodies', async () => {
    const provider = new StalwartJMAPProvider();
    const queryEmails = vi.fn().mockImplementation(async (_mailboxId: string, options: any) => {
      if (options.filter?.hasAttachment) {
        throw new UnsupportedFilterError('not supported');
      }
      return { ids: ['with-attachment', 'plain'], position: 0, total: 2 };
    });
    const getEmails = vi.fn().mockResolvedValue([
      { id: 'with-attachment', hasAttachment: true, keywords: {} },
      { id: 'plain', hasAttachment: false, keywords: {} },
    ]);
    withClient(provider, { queryEmails, getEmails });

    const ids = await provider.getMessageIds('account-1', 'inbox-1', {
      filter: 'attachments',
    });

    expect(ids).toEqual(['with-attachment']);
    expect(getEmails).toHaveBeenCalledWith(['with-attachment', 'plain'], {
      accountId: 'jmap-account',
      properties: ['id', 'hasAttachment', 'keywords'],
    });
  });

  it('sends a text search as one query scoped to the folder', async () => {
    const provider = new StalwartJMAPProvider();
    const queryEmails = vi.fn().mockResolvedValue({ ids: ['message-1'], position: 0 });
    withClient(provider, { queryEmails });

    await provider.getMessageIds('account-1', 'inbox-1', { q: 'quarterly report' });

    expect(queryEmails.mock.calls[0]![1].filter).toEqual({
      operator: 'AND',
      conditions: [
        { inMailbox: 'inbox-1' },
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
  });
});
