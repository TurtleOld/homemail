/**
 * A sweep whose rule action hits a rejected OAuth grant pauses the account
 * without marking the message as processed.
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
vi.mock('@/lib/storage', () => ({
  readStorage: vi.fn(),
  writeStorage: vi.fn(),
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
import { isAutoSortAccountPaused } from '@/lib/auto-sort-pause';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

const ACCOUNT_ID = 'account@example.test';

describe('auto-sort sweep reauthorization handling', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    (globalThis as { __autoSortPausedAccounts?: Map<string, number> }).__autoSortPausedAccounts =
      new Map();
    mocks.loadTokens.mockResolvedValue(
      new Map([[ACCOUNT_ID, { accessToken: 'token', tokenType: 'Bearer' }]])
    );
    mocks.loadRules.mockResolvedValue([
      {
        id: 'rule-1',
        name: 'Move to archive',
        enabled: true,
        conditions: { logic: 'AND', conditions: [] },
        actions: [{ type: 'moveToFolder', folderId: 'archive' }],
        priority: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    mocks.loadProcessedMessages.mockResolvedValue({ ids: {} });
    mocks.checkMessageMatchesRule.mockResolvedValue(true);
    mocks.applyRuleActions
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new OAuthReauthorizationRequiredError());
    const message = (id: string) => ({
      id,
      from: { email: 'sender@example.test' },
      to: [],
      subject: 'Hi',
      snippet: '',
      date: new Date(0),
      flags: { unread: true, starred: false, important: false, hasAttachments: false },
      size: 1,
    });
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders: vi.fn().mockResolvedValue([
        { id: 'inbox', name: 'Inbox', role: 'inbox', unreadCount: 0 },
      ]),
      getMessages: vi.fn().mockResolvedValue({
        messages: [message('msg-1'), message('msg-2')],
      }),
    });
  });

  it('saves the messages processed before the reauthorization failure and stops', async () => {
    await processAutoSortRules(ACCOUNT_ID);

    expect(mocks.applyRuleActions).toHaveBeenCalledTimes(2);
    expect(isAutoSortAccountPaused(ACCOUNT_ID)).toBe(true);
    expect(mocks.flushProcessedMessages).toHaveBeenCalledTimes(1);
    const [flushedAccount, flushedMarks] = mocks.flushProcessedMessages.mock.calls[0];
    expect(flushedAccount).toBe(ACCOUNT_ID);
    expect(Object.keys(flushedMarks)).toEqual(['msg-1']);
  });
});
