/**
 * Which accounts the auto-sort sweep works on.
 *
 * OAuth is the only account source: a leftover accounts list on disk names
 * mailboxes nobody has authorized, and sweeping them fails on every run.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadTokens: vi.fn(),
  invalidateCache: vi.fn(),
  readStorage: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  loadRules: vi.fn(),
  loadProcessedMessages: vi.fn(),
  flushProcessedMessages: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/oauth-token-store', () => ({
  OAuthTokenStore: class {
    invalidateCache = mocks.invalidateCache;
    loadTokens = mocks.loadTokens;
  },
}));
vi.mock('@/lib/storage', () => ({
  readStorage: mocks.readStorage,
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
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { processAutoSortRules } from '@/scripts/process-auto-sort-rules';
import { isAutoSortAccountPaused, pauseAutoSortAccount } from '@/lib/auto-sort-pause';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

describe('auto-sort sweep account discovery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    globalThis.__legacyAutoSortSieveConfirmedAccounts = undefined;
    (globalThis as { __autoSortPausedAccounts?: Map<string, number> }).__autoSortPausedAccounts =
      new Map();
    mocks.readStorage.mockResolvedValue([{ id: 'legacy@example.test' }]);
    mocks.loadRules.mockResolvedValue([]);
    mocks.loadProcessedMessages.mockResolvedValue({ ids: {} });
  });

  it('sweeps nothing instead of the accounts of a legacy accounts file', async () => {
    mocks.loadTokens.mockResolvedValue(new Map());

    await processAutoSortRules();

    expect(mocks.readStorage).not.toHaveBeenCalledWith('accounts', expect.anything());
    expect(mocks.getMailProviderForAccount).not.toHaveBeenCalled();
  });

  it('sweeps the accounts that hold an OAuth token', async () => {
    mocks.loadTokens.mockResolvedValue(
      new Map([['authorized@example.test', { accessToken: 'token', tokenType: 'Bearer' }]])
    );
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders: vi.fn().mockResolvedValue([]),
    });

    await processAutoSortRules();

    expect(mocks.getMailProviderForAccount).toHaveBeenCalledWith('authorized@example.test');
    expect(mocks.readStorage).not.toHaveBeenCalledWith('accounts', expect.anything());
  });

  it('processes only the requested account without reading other tokens', async () => {
    mocks.loadTokens.mockResolvedValue(
      new Map([['other@example.test', { accessToken: 'token', tokenType: 'Bearer' }]])
    );
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders: vi.fn().mockResolvedValue([]),
    });

    await processAutoSortRules('current@example.test');

    expect(mocks.loadTokens).not.toHaveBeenCalled();
    expect(mocks.getMailProviderForAccount).toHaveBeenCalledTimes(1);
    expect(mocks.getMailProviderForAccount).toHaveBeenCalledWith('current@example.test');
  });

  it('does not start a second pass for an account already being scanned', async () => {
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders: vi.fn().mockResolvedValue([]),
    });
    let releaseRules: (() => void) | undefined;
    mocks.loadRules.mockReturnValue(
      new Promise((resolve) => {
        releaseRules = () => resolve([]);
      })
    );

    const first = processAutoSortRules('current@example.test');
    const second = processAutoSortRules('current@example.test');

    expect(mocks.getMailProviderForAccount).toHaveBeenCalledTimes(1);
    expect(mocks.loadRules).toHaveBeenCalledTimes(1);

    releaseRules?.();
    await Promise.all([first, second]);
  });

  it('skips a paused account during the periodic sweep', async () => {
    mocks.loadTokens.mockResolvedValue(
      new Map([
        ['paused@example.test', { accessToken: 'token', tokenType: 'Bearer' }],
        ['active@example.test', { accessToken: 'token', tokenType: 'Bearer' }],
      ])
    );
    pauseAutoSortAccount('paused@example.test');
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders: vi.fn().mockResolvedValue([]),
    });

    await processAutoSortRules();

    expect(mocks.getMailProviderForAccount).toHaveBeenCalledTimes(1);
    expect(mocks.getMailProviderForAccount).toHaveBeenCalledWith('active@example.test');
  });

  it('skips sorting an account until legacy Sieve cleanup is confirmed and retries on the next scan', async () => {
    mocks.loadTokens.mockResolvedValue(
      new Map([['guarded@example.test', { accessToken: 'token', tokenType: 'Bearer' }]])
    );
    const getSieveScriptsWithState = vi
      .fn()
      .mockRejectedValueOnce(new Error('JMAP temporarily unavailable'))
      .mockResolvedValueOnce({ scripts: [], state: 'state-1' });
    const getFolders = vi.fn().mockResolvedValue([]);
    mocks.loadRules.mockResolvedValue([
      { id: 'rule-1', name: 'Rule', enabled: true, conditions: { logic: 'AND', conditions: [] }, actions: [] },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders,
      getSieveScriptsWithState,
      deleteSieveScript: vi.fn(),
    });

    await processAutoSortRules();

    expect(getFolders).not.toHaveBeenCalled();

    await processAutoSortRules();

    expect(getSieveScriptsWithState).toHaveBeenCalledTimes(2);
    expect(getFolders).toHaveBeenCalledWith('guarded@example.test');
  });

  it('pauses an account whose sweep is rejected for reauthorization', async () => {
    mocks.loadTokens.mockResolvedValue(
      new Map([['rejected@example.test', { accessToken: 'token', tokenType: 'Bearer' }]])
    );
    mocks.loadRules.mockResolvedValue([
      { id: 'rule-1', name: 'Rule', enabled: true, conditions: [], actions: [] },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders: vi.fn().mockRejectedValue(new OAuthReauthorizationRequiredError()),
    });

    await processAutoSortRules();

    expect(isAutoSortAccountPaused('rejected@example.test')).toBe(true);

    await processAutoSortRules();

    expect(mocks.getMailProviderForAccount).toHaveBeenCalledTimes(1);
  });

});
