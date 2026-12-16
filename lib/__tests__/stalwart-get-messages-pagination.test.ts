import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  accounts: { 'login@example.test': {} },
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
 * Builds the message details a page of ids expands to.
 *
 * Args:
 *   ids: Message ids the detail request names.
 *
 * Returns:
 *   One list item per id.
 */
function detailsFor(ids: string[]) {
  return ids.map((id) => ({
    id,
    threadId: `${id}-thread`,
    from: [{ email: 'sender@example.test' }],
    to: [],
    subject: 'subject',
    receivedAt: '2026-11-20T10:00:00Z',
    keywords: {},
  }));
}

/**
 * Builds one query-with-get page response.
 *
 * Args:
 *   ids: Ids the query matched.
 *   position: Position the server reports for the page.
 *   total: Match count the server reports.
 *
 * Returns:
 *   The response of one listing call.
 */
function page(ids: string[], position = 0, total?: number) {
  return { ids, position, total, emails: detailsFor(ids) };
}

/**
 * Decodes the position a provider cursor points at.
 *
 * Args:
 *   cursor: Cursor returned by the provider.
 *
 * Returns:
 *   The position stored in it.
 */
function cursorPosition(cursor: string): number {
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8')).position;
}

describe('StalwartJMAPProvider getMessages pagination', () => {
  it('continues after a page the server clamped below the requested size', async () => {
    const firstPage = Array.from({ length: 250 }, (_, index) => `message-${index + 1}`);
    const remaining = Array.from({ length: 150 }, (_, index) => `message-${index + 251}`);
    const listEmails = vi
      .fn()
      .mockResolvedValueOnce(page(firstPage, 0, 400))
      .mockResolvedValueOnce(page(remaining, 250, 400));
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
    });

    const firstResult = await provider.getMessages('login@example.test', 'inbox-1', { limit: 500 });

    expect(listEmails.mock.calls[0][1]).toMatchObject({ calculateTotal: true, limit: 501 });
    expect(firstResult.messages).toHaveLength(250);
    expect(firstResult.nextCursor).toBeDefined();
    expect(cursorPosition(firstResult.nextCursor!)).toBe(250);

    const secondResult = await provider.getMessages('login@example.test', 'inbox-1', {
      limit: 500,
      cursor: firstResult.nextCursor,
    });

    expect(listEmails.mock.calls[1][1]).toMatchObject({ position: 250 });
    expect(secondResult.messages).toHaveLength(150);
    expect(secondResult.nextCursor).toBeUndefined();
  });

  it('falls back to the returned page size when the server reports no total', async () => {
    const ids = Array.from({ length: 51 }, (_, index) => `message-${index + 1}`);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails: vi.fn().mockResolvedValue(page(ids, 0)),
    });

    const result = await provider.getMessages('login@example.test', 'inbox-1', { limit: 50 });

    expect(result.messages).toHaveLength(50);
    expect(cursorPosition(result.nextCursor!)).toBe(50);
  });

  it('returns messages in the order Email/query returned their ids', async () => {
    const orderedIds = ['message-3', 'message-1', 'message-2'];
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails: vi.fn().mockResolvedValue({
        ids: orderedIds,
        position: 0,
        total: 3,
        emails: detailsFor([...orderedIds].reverse()),
      }),
    });

    const result = await provider.getMessages('login@example.test', 'inbox-1', { limit: 50 });

    expect(result.messages.map((message) => message.id)).toEqual(orderedIds);
  });
});
