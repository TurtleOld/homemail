/**
 * Thread loading of the Stalwart provider.
 *
 * A thread is one conversation, so its messages are fetched with a single
 * batched Email/get rather than one request per message, and the details have
 * to come back in thread order regardless of the order the server lists them.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

function email(id: string) {
  return {
    id,
    threadId: 'thread-1',
    mailboxIds: { inbox: true },
    keywords: { $seen: true },
    size: 42,
    receivedAt: '2026-07-18T10:00:00Z',
    from: [{ email: 'sender@example.test' }],
    to: [{ email: 'recipient@example.test' }],
    subject: 'Thread subject',
    bodyStructure: { type: 'multipart/alternative', subParts: [] },
    bodyValues: {
      '1': { value: `body of ${id}` },
      '2': { value: `<p>${id}</p>` },
    },
    textBody: [{ partId: '1', type: 'text/plain' }],
    htmlBody: [{ partId: '2', type: 'text/html' }],
  };
}

function withClient(provider: StalwartJMAPProvider, client: Record<string, unknown>) {
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue({
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'jmap-account' },
        accounts: { 'jmap-account': {} },
      }),
      ...client,
    });
}

describe('Stalwart thread loading', () => {
  it('loads the latest 50 messages with one Email/get and keeps thread order', async () => {
    const provider = new StalwartJMAPProvider();
    const emailIds = Array.from({ length: 84 }, (_, index) => `message-${index + 1}`);
    const getThreadEmailIds = vi.fn().mockResolvedValue(emailIds);
    const getEmails = vi.fn().mockImplementation(async (ids: string[]) =>
      [...ids].reverse().map(email)
    );
    withClient(provider, { getThreadEmailIds, getEmails });
    const getMessage = vi.spyOn(provider, 'getMessage');

    const result = await provider.getThread('current-account', 'thread-1', 500);

    expect(getThreadEmailIds).toHaveBeenCalledWith('thread-1', 'jmap-account');
    expect(getMessage).not.toHaveBeenCalled();
    expect(getEmails).toHaveBeenCalledTimes(1);

    const [requestedIds, options] = getEmails.mock.calls[0]!;
    expect(requestedIds).toEqual(emailIds.slice(-50));
    expect(options).toMatchObject({
      accountId: 'jmap-account',
      fetchTextBodyValues: true,
      fetchHTMLBodyValues: true,
    });
    expect(options.properties).toEqual(expect.arrayContaining(['bodyStructure', 'bodyValues']));

    expect(result).toMatchObject({ total: 84, truncated: true });
    expect(result?.messages.map((message) => message.id)).toEqual(emailIds.slice(-50));
    expect(result?.messages[0]!.body).toEqual({
      text: 'body of message-35',
      html: '<p>message-35</p>',
    });
    expect(result?.messages[0]!.date).toEqual(new Date('2026-07-18T10:00:00Z'));
    expect(result?.messages[0]!.flags).toEqual({
      unread: false,
      starred: false,
      important: false,
      hasAttachments: false,
    });
  });

  it('keeps the bounded limit when the caller asks for more', async () => {
    const provider = new StalwartJMAPProvider();
    const emailIds = Array.from({ length: 60 }, (_, index) => `message-${index + 1}`);
    const getEmails = vi.fn().mockResolvedValue([]);
    withClient(provider, {
      getThreadEmailIds: vi.fn().mockResolvedValue(emailIds),
      getEmails,
    });

    await provider.getThread('current-account', 'thread-1', 500);

    expect(getEmails).toHaveBeenCalledWith(emailIds.slice(-50), expect.anything());
  });

  it('keeps the readable messages of a thread when one of them cannot be mapped', async () => {
    const provider = new StalwartJMAPProvider();
    const getEmails = vi.fn().mockResolvedValue([
      email('message-1'),
      { ...email('message-2'), to: 'not-a-list' },
    ]);
    withClient(provider, {
      getThreadEmailIds: vi.fn().mockResolvedValue(['message-1', 'message-2']),
      getEmails,
    });

    const result = await provider.getThread('current-account', 'thread-1');

    expect(result?.messages.map((message) => message.id)).toEqual(['message-1']);
    expect(result?.total).toBe(2);
  });

  it('reports a thread whose messages are all gone as missing', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, {
      getThreadEmailIds: vi.fn().mockResolvedValue(['message-1']),
      getEmails: vi.fn().mockResolvedValue([]),
    });

    expect(await provider.getThread('current-account', 'thread-1')).toBeNull();
  });

  it('lets a failed batch reach the caller instead of reporting a missing thread', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, {
      getThreadEmailIds: vi.fn().mockResolvedValue(['message-1']),
      getEmails: vi.fn().mockRejectedValue(new Error('JMAP request failed')),
    });

    await expect(provider.getThread('current-account', 'thread-1')).rejects.toThrow(
      'JMAP request failed'
    );
  });

  it('reports an unknown thread as missing', async () => {
    const provider = new StalwartJMAPProvider();
    withClient(provider, {
      getThreadEmailIds: vi.fn().mockResolvedValue(null),
      getEmails: vi.fn(),
    });

    expect(await provider.getThread('current-account', 'missing-thread')).toBeNull();
  });
});
