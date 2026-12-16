/**
 * End-to-end query shape of the messages route.
 *
 * A structured search is converted once into a message filter; its operator
 * text must not also reach the provider as a literal text search.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getProvider: vi.fn(),
  readStorage: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({ getMailProviderForAccount: mocks.getProvider }));
vi.mock('@/lib/storage', () => ({ readStorage: mocks.readStorage }));

import { GET } from '@/app/api/mail/messages/route';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'jmap-account' },
  accounts: { 'jmap-account': {} },
};

const FILTER_GROUP = {
  logic: 'AND',
  conditions: [{ field: 'body', operator: 'contains', value: 'invoice', caseSensitive: false }],
};

/**
 * Builds a provider whose JMAP client records listing queries.
 *
 * Returns:
 *   The provider plus the mock recording the query-with-get listing calls.
 */
function providerWithQueryMock() {
  const listEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, emails: [] });
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: 'mailbox-inbox', name: 'Inbox', role: 'inbox' },
      ]),
      listEmails,
      getEmails: vi.fn().mockResolvedValue([]),
    });
  return { provider, listEmails };
}

describe('/api/mail/messages structured query', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.readStorage.mockResolvedValue({});
  });

  it('sends the body filter without the operator text as a second search', async () => {
    const { provider, listEmails } = providerWithQueryMock();
    mocks.getProvider.mockReturnValue(provider);
    const messageFilter = JSON.stringify({ filterGroup: FILTER_GROUP });

    const response = await GET(
      new NextRequest(
        `https://app.example.test/api/mail/messages?folderId=inbox&q=${encodeURIComponent(
          'body:"invoice"'
        )}&messageFilter=${encodeURIComponent(messageFilter)}`
      )
    );

    expect(response.status).toBe(200);
    expect(listEmails).toHaveBeenCalledTimes(1);
    expect(listEmails.mock.calls[0][1].filter).toEqual({
      body: 'invoice',
      inMailbox: 'mailbox-inbox',
    });
  });
});
