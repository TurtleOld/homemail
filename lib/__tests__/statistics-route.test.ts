import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getProvider: vi.fn(),
  readStorage: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getProvider,
}));
vi.mock('@/lib/storage', () => ({ readStorage: mocks.readStorage }));

import { GET } from '@/app/api/mail/statistics/route';
import { convertFilterToJMAP } from '@/lib/filter-to-jmap';

const FOLDERS = [
  { id: 'inbox', name: 'Inbox', role: 'inbox', unreadCount: 2, totalCount: 10 },
  { id: 'sent', name: 'Sent', role: 'sent', unreadCount: 0, totalCount: 4 },
  { id: 'drafts', name: 'Drafts', role: 'drafts', unreadCount: 3, totalCount: 7 },
];

/** First day the chart shows when the clock is frozen at 2026-12-01T00:00:00Z. */
const PERIOD_START = '2026-11-02T00:00:00.000Z';

describe('mail statistics read-only failure boundary', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.readStorage.mockResolvedValue({});
  });

  it('rejects a request with no session credentials', async () => {
    mocks.getSession.mockResolvedValue(null);
    const response = await GET();
    expect(response.status).toBe(401);
    expect(mocks.getProvider).not.toHaveBeenCalled();
  });

  it('returns a controlled failure when Stalwart is unavailable', async () => {
    mocks.getSession.mockResolvedValue({ accountId: 'mailbox@example.test' });
    mocks.getProvider.mockReturnValue({ getFolders: vi.fn().mockRejectedValue(new Error('network down')) });
    const response = await GET();
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Internal server error' });
  });

  it('returns a controlled failure for an invalid provider response', async () => {
    mocks.getSession.mockResolvedValue({ accountId: 'mailbox@example.test' });
    mocks.getProvider.mockReturnValue({ getFolders: vi.fn().mockResolvedValue(null) });
    const response = await GET();
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Internal server error' });
  });
});

describe('mail statistics period and totals', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
    mocks.readStorage.mockImplementation((_key: string, fallback: unknown) =>
      Promise.resolve(fallback)
    );
    mocks.getSession.mockResolvedValue({ accountId: 'mailbox@example.test' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Builds the provider methods the statistics route reads from. */
  function providerWith({
    getMessages,
    totalMessages = 0,
  }: {
    getMessages: ReturnType<typeof vi.fn>;
    totalMessages?: number;
  }) {
    return {
      getFolders: vi.fn().mockResolvedValue(FOLDERS),
      getMessages,
      getAccountMessageTotal: vi.fn().mockResolvedValue(totalMessages),
    };
  }

  it('asks for the period that starts with the first chart bucket', async () => {
    const getMessages = vi.fn().mockResolvedValue({ messages: [] });
    mocks.getProvider.mockReturnValue(providerWith({ getMessages }));

    const response = await GET();

    expect(response.status).toBe(200);
    expect(getMessages.mock.calls.map(([, folderId]) => folderId)).toEqual(['inbox', 'sent']);
    for (const [, , options] of getMessages.mock.calls) {
      expect(options.q).toBeUndefined();
      expect(options.messageFilter.filterGroup.conditions).toEqual([
        { field: 'date', operator: 'gte', value: PERIOD_START },
      ]);
    }

    // One second earlier than the bucket start, because Stalwart compares the
    // bound strictly on whole seconds: a message exactly at the bucket start is
    // part of the period.
    const periodGroup = getMessages.mock.calls[0][2].messageFilter.filterGroup;
    expect(convertFilterToJMAP(periodGroup)).toEqual({ after: '2026-11-01T23:59:59Z' });
  });

  it('counts a message on the first bucket day and spans every page', async () => {
    const onBoundary = { id: 'message-1', from: { email: 'alice@example.test' }, date: PERIOD_START };
    const onSameDay = {
      id: 'message-2',
      from: { email: 'bob@example.test' },
      date: '2026-11-02T18:30:00.000Z',
    };
    const getMessages = vi
      .fn()
      .mockResolvedValueOnce({ messages: [onBoundary], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ messages: [onSameDay] })
      .mockResolvedValueOnce({ messages: [] });
    mocks.getProvider.mockReturnValue(providerWith({ getMessages }));

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(getMessages.mock.calls[1][2]).toMatchObject({ cursor: 'page-2' });
    expect(body.messagesByDay[0]).toEqual({ date: '2026-11-02', incoming: 2, outgoing: 0 });
    expect(body.topSenders).toEqual([
      { email: 'alice@example.test', count: 1 },
      { email: 'bob@example.test', count: 1 },
    ]);
  });

  it('reports the account-wide total instead of summing folder totals', async () => {
    mocks.getProvider.mockReturnValue(
      providerWith({ getMessages: vi.fn().mockResolvedValue({ messages: [] }), totalMessages: 19 })
    );

    const response = await GET();
    const body = await response.json();

    expect(body.totalMessages).toBe(19);
    expect(body.totalUnread).toBe(2);
    expect(body.totalDrafts).toBe(7);
    expect(body.truncated).toBe(false);
  });

  it('reports a partial count when the page cap is reached', async () => {
    const page = { messages: [{ id: 'message-1', from: { email: 'a@example.test' }, date: PERIOD_START }] };
    const getMessages = vi.fn(async (_accountId: string, folderId: string) =>
      folderId === 'inbox' ? { ...page, nextCursor: 'still-more' } : { messages: [] }
    );
    mocks.getProvider.mockReturnValue(providerWith({ getMessages, totalMessages: 1 }));

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.truncated).toBe(true);
    // The inbox stopped at the page cap, the sent folder needed one page.
    expect(getMessages).toHaveBeenCalledTimes(41);
  });
});
