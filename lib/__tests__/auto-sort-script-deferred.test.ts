/**
 * Deferred age-based rules must stay out of the processed cache.
 *
 * A message younger than the rule's threshold matched the rule but could not
 * be acted on yet; caching it would hide it from later sweeps until the cache
 * entry expires.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadTokens: vi.fn(),
  invalidateCache: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  loadRules: vi.fn(),
  loadProcessedMessages: vi.fn(),
  flushProcessedMessages: vi.fn(),
  checkMessageMatchesRule: vi.fn(),
  applyRuleActions: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/oauth-token-store', () => ({
  OAuthTokenStore: class {
    invalidateCache = mocks.invalidateCache;
    loadTokens = mocks.loadTokens;
  },
}));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/filter-rules-store', () => ({ loadRules: mocks.loadRules }));
vi.mock('@/lib/auto-sort-processed-cache', () => ({
  loadProcessedMessages: mocks.loadProcessedMessages,
  flushProcessedMessages: mocks.flushProcessedMessages,
}));
vi.mock('@/lib/apply-auto-sort-rules', () => ({
  checkMessageMatchesRule: mocks.checkMessageMatchesRule,
  applyRuleActions: mocks.applyRuleActions,
}));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { processAutoSortRules } from '@/scripts/process-auto-sort-rules';

const ACCOUNT_ID = 'account@example.test';

let getMessages: ReturnType<typeof vi.fn>;

const RULE = {
  id: 'rule-1',
  name: 'Archive old mail',
  enabled: true,
  conditions: { logic: 'AND', conditions: [] },
  actions: [{ type: 'autoArchive', payload: { days: 30 } }],
  priority: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe('auto-sort sweep deferred age rules', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.loadRules.mockResolvedValue([RULE]);
    mocks.loadProcessedMessages.mockResolvedValue({ resetAt: 0, ids: {} });
    mocks.checkMessageMatchesRule.mockResolvedValue(true);
    getMessages = vi.fn().mockResolvedValue({
      messages: [
        {
          id: 'msg-1',
          from: { email: 'sender@example.test' },
          to: [],
          subject: 'Hi',
          snippet: '',
          date: new Date(),
          flags: { unread: true, starred: false, important: false, hasAttachments: false },
          size: 10,
        },
      ],
    });
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders: vi.fn().mockResolvedValue([
        { id: 'inbox-id', name: 'Inbox', role: 'inbox', unreadCount: 0 },
      ]),
      getMessages,
      getMessage: vi.fn(),
      bulkUpdateMessages: vi.fn(),
      updateMessageFlags: vi.fn(),
      getFoldersAgain: vi.fn(),
    });
  });

  it('does not cache a message whose age action is deferred', async () => {
    mocks.applyRuleActions.mockResolvedValue({ deferred: true });

    await processAutoSortRules(ACCOUNT_ID);

    expect(mocks.applyRuleActions).toHaveBeenCalledTimes(1);
    expect(mocks.flushProcessedMessages).not.toHaveBeenCalled();
  });

  it('caches a message once its actions were applied', async () => {
    mocks.applyRuleActions.mockResolvedValue({ deferred: false });

    await processAutoSortRules(ACCOUNT_ID);

    expect(mocks.flushProcessedMessages).toHaveBeenCalledWith(ACCOUNT_ID, {
      'msg-1': expect.any(Number),
    });
  });

  it('walks every page before applying actions so pages cannot be skipped', async () => {
    const order: string[] = [];
    getMessages.mockImplementation(async (_accountId, _folderId, options) => {
      const cursor = (options as { cursor?: string }).cursor;
      order.push(cursor ? `page:${cursor}` : 'page:first');
      if (cursor) {
        return {
          messages: [
            {
              id: 'msg-2',
              from: { email: 'sender@example.test' },
              to: [],
              subject: 'Older',
              snippet: '',
              date: new Date(),
              flags: { unread: true, starred: false, important: false, hasAttachments: false },
              size: 10,
            },
          ],
        };
      }
      return {
        messages: [
          {
            id: 'msg-1',
            from: { email: 'sender@example.test' },
            to: [],
            subject: 'Hi',
            snippet: '',
            date: new Date(),
            flags: { unread: true, starred: false, important: false, hasAttachments: false },
            size: 10,
          },
        ],
        nextCursor: 'cursor-1',
      };
    });
    mocks.applyRuleActions.mockImplementation(async (messageId: string) => {
      order.push(`apply:${messageId}`);
      return { deferred: messageId === 'msg-1' };
    });

    await processAutoSortRules(ACCOUNT_ID);

    expect(order).toEqual(['page:first', 'page:cursor-1', 'apply:msg-1', 'apply:msg-2']);
    expect(getMessages).toHaveBeenCalledTimes(2);
    expect(getMessages.mock.calls[1][2]).toMatchObject({ cursor: 'cursor-1' });
    expect(mocks.applyRuleActions).toHaveBeenCalledTimes(2);
    expect(mocks.flushProcessedMessages).toHaveBeenCalledWith(ACCOUNT_ID, {
      'msg-2': expect.any(Number),
    });
  });
});
