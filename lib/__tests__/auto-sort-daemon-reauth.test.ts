/**
 * The daemon pauses an account whose OAuth grant needs a new authorization and
 * cleans up everything it kept once the account is removed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invalidateCache: vi.fn(),
  loadTokens: vi.fn(),
  readStorage: vi.fn(),
  writeStorage: vi.fn(),
  getProviderForAccount: vi.fn(),
  subscribeToUpdates: vi.fn(),
  getFolders: vi.fn(),
  getAccount: vi.fn(),
  getMessage: vi.fn(),
  processNewMessage: vi.fn(),
  sendPushNotification: vi.fn(),
}));

vi.mock('@/lib/oauth-token-store', () => ({
  OAuthTokenStore: class {
    invalidateCache = mocks.invalidateCache;
    loadTokens = mocks.loadTokens;
  },
}));
vi.mock('@/lib/storage', () => ({
  readStorage: mocks.readStorage,
  writeStorage: mocks.writeStorage,
  withStorageLock: async (_keys: string[] | string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getProviderForAccount,
}));
vi.mock('@/lib/process-new-message', () => ({ processNewMessage: mocks.processNewMessage }));
vi.mock('@/lib/ntfy', () => ({ sendPushNotification: mocks.sendPushNotification }));
vi.mock('@/lib/filter-job-queue', () => ({
  claimNextPendingJob: vi.fn().mockResolvedValue(undefined),
  markJobCompleted: vi.fn(),
  markJobFailed: vi.fn(),
  cleanupOldJobs: vi.fn().mockResolvedValue(undefined),
  resetStuckProcessingJobs: vi.fn().mockResolvedValue(0),
}));
vi.mock('@/lib/apply-auto-sort-rules', () => ({
  checkMessageMatchesRule: vi.fn(),
  applyRuleActions: vi.fn(),
}));
vi.mock('@/scripts/process-auto-sort-rules', () => ({
  processAutoSortRules: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { startAutoSortDaemon } from '@/lib/auto-sort-daemon';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';
import { isAutoSortAccountPaused, pauseAutoSortAccount } from '@/lib/auto-sort-pause';

const ACCOUNT_ID = 'account@example.test';

let subscription: (event: { type: string; data?: Record<string, unknown> }) => Promise<void>;

describe('auto-sort daemon OAuth reauthorization pause', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    globalThis.__autoSortDaemonStarted = false;
    globalThis.__autoSortDaemonUnsubscribes = new Map();
    globalThis.__autoSortDaemonQueues = new Map();
    globalThis.__autoSortDaemonProcessing = new Map();
    globalThis.__autoSortDaemonFolderCache = new Map();
    globalThis.__autoSortDaemonDeferredEvents = new Map();
    globalThis.__autoSortDaemonMessageHandlers = new Map();
    globalThis.__autoSortDaemonSpilledBacklog = new Set();
    globalThis.__autoSortDaemonSpilledAttempts = new Map();
    globalThis.__autoSortDaemonQueueTokens = new Map();
    globalThis.__autoSortDaemonAccountGenerations = new Map();
    (globalThis as { __autoSortPausedAccounts?: Map<string, number> }).__autoSortPausedAccounts =
      new Map();

    mocks.loadTokens.mockResolvedValue(
      new Map([
        [
          ACCOUNT_ID,
          { accessToken: 'token-1', tokenType: 'Bearer', issuedAt: Date.now() - 60_000 },
        ],
      ])
    );
    mocks.readStorage.mockResolvedValue([]);
    mocks.writeStorage.mockResolvedValue(undefined);
    mocks.subscribeToUpdates.mockImplementation(
      (_accountId: string, handler: typeof subscription) => {
        subscription = handler;
        return vi.fn();
      }
    );
    mocks.getFolders.mockResolvedValue([]);
    mocks.getAccount.mockResolvedValue({ email: ACCOUNT_ID });
    mocks.getMessage.mockResolvedValue({
      id: 'msg-1',
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [],
      subject: 'Hi',
      date: new Date().toISOString(),
    });
    mocks.processNewMessage.mockResolvedValue(undefined);
    mocks.sendPushNotification.mockResolvedValue(true);
    mocks.getProviderForAccount.mockReturnValue({
      subscribeToUpdates: mocks.subscribeToUpdates,
      getFolders: mocks.getFolders,
      getAccount: mocks.getAccount,
      getMessage: mocks.getMessage,
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    globalThis.__autoSortDaemonStarted = false;
    globalThis.__autoSortDaemonUnsubscribes = undefined;
    globalThis.__autoSortDaemonQueues = undefined;
    globalThis.__autoSortDaemonProcessing = undefined;
    globalThis.__autoSortDaemonFolderCache = undefined;
    globalThis.__autoSortDaemonDeferredEvents = undefined;
    globalThis.__autoSortDaemonMessageHandlers = undefined;
    globalThis.__autoSortDaemonSpilledBacklog = undefined;
    globalThis.__autoSortDaemonSpilledAttempts = undefined;
    globalThis.__autoSortDaemonQueueTokens = undefined;
    globalThis.__autoSortDaemonAccountGenerations = undefined;
    (globalThis as { __autoSortPausedAccounts?: Map<string, number> }).__autoSortPausedAccounts =
      undefined;
  });

  it('stops polling after the provider reports a reauthorization and waits for a new sign-in', async () => {
    await startAutoSortDaemon();
    expect(mocks.subscribeToUpdates).toHaveBeenCalledTimes(1);
    const unsubscribe = mocks.subscribeToUpdates.mock.results[0].value as ReturnType<typeof vi.fn>;

    await subscription({ type: 'oauth.reauthorization_required', data: { accountId: ACCOUNT_ID } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(unsubscribe).toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.subscribeToUpdates).toHaveBeenCalledTimes(1);

    // A new sign-in stores a fresher token record for the same account.
    mocks.loadTokens.mockResolvedValue(
      new Map([
        [
          ACCOUNT_ID,
          { accessToken: 'token-2', tokenType: 'Bearer', issuedAt: Date.now() },
        ],
      ])
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.subscribeToUpdates).toHaveBeenCalledTimes(2);
  });

  it('pauses the account when a message handler hits a rejected grant', async () => {
    mocks.getMessage.mockRejectedValue(new OAuthReauthorizationRequiredError());
    await startAutoSortDaemon();
    const unsubscribe = mocks.subscribeToUpdates.mock.results[0].value as ReturnType<typeof vi.fn>;

    await subscription({ type: 'message.new', data: { messageId: 'msg-1', folderId: 'inbox' } });
    await vi.advanceTimersByTimeAsync(1000);

    expect(unsubscribe).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.subscribeToUpdates).toHaveBeenCalledTimes(1);
  });

  it('clears the queue and spilled retry counters when an account is removed', async () => {
    await startAutoSortDaemon();
    const unsubscribe = mocks.subscribeToUpdates.mock.results[0].value as ReturnType<typeof vi.fn>;
    globalThis.__autoSortDaemonQueues?.set(ACCOUNT_ID, [vi.fn()]);
    globalThis.__autoSortDaemonProcessing?.set(ACCOUNT_ID, false);
    globalThis.__autoSortDaemonSpilledAttempts?.set(`${ACCOUNT_ID}:msg-1`, 4);

    mocks.loadTokens.mockResolvedValue(new Map());
    await vi.advanceTimersByTimeAsync(60_000);

    expect(unsubscribe).toHaveBeenCalled();
    expect(globalThis.__autoSortDaemonQueues?.has(ACCOUNT_ID)).toBe(false);
    expect(globalThis.__autoSortDaemonProcessing?.has(ACCOUNT_ID)).toBe(false);
    expect(
      [...(globalThis.__autoSortDaemonSpilledAttempts?.keys() ?? [])].filter((key) =>
        key.startsWith(`${ACCOUNT_ID}:`)
      )
    ).toEqual([]);
  });

  it('stops the active subscription when the scan already set the pause marker', async () => {
    await startAutoSortDaemon();
    const unsubscribe = mocks.subscribeToUpdates.mock.results[0].value as ReturnType<typeof vi.fn>;
    pauseAutoSortAccount(ACCOUNT_ID);

    await subscription({ type: 'oauth.reauthorization_required', data: { accountId: ACCOUNT_ID } });
    await vi.advanceTimersByTimeAsync(1000);

    expect(unsubscribe).toHaveBeenCalled();
    expect(globalThis.__autoSortDaemonUnsubscribes?.has(ACCOUNT_ID)).toBe(false);

    mocks.loadTokens.mockResolvedValue(
      new Map([
        [
          ACCOUNT_ID,
          { accessToken: 'token-2', tokenType: 'Bearer', issuedAt: Date.now() + 1000 },
        ],
      ])
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.subscribeToUpdates).toHaveBeenCalledTimes(2);
  });

  it('keeps a stale processor from refilling a paused account or resetting the new processor flag', async () => {
    let releaseFirstRead: ((events: unknown[]) => void) | undefined;
    const firstRead = new Promise<unknown[]>((resolve) => {
      releaseFirstRead = resolve;
    });
    const secondRead = new Promise<unknown[]>(() => {});
    let spillReads = 0;
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === `autoSortOverflowEvents:${ACCOUNT_ID}`) {
        spillReads += 1;
        return spillReads === 1 ? firstRead : secondRead;
      }
      return fallback;
    });

    await startAutoSortDaemon();
    await subscription({ type: 'oauth.reauthorization_required', data: { accountId: ACCOUNT_ID } });
    await vi.advanceTimersByTimeAsync(1000);

    mocks.loadTokens.mockResolvedValue(
      new Map([
        [
          ACCOUNT_ID,
          { accessToken: 'token-2', tokenType: 'Bearer', issuedAt: Date.now() + 1000 },
        ],
      ])
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.subscribeToUpdates).toHaveBeenCalledTimes(2);
    expect(globalThis.__autoSortDaemonProcessing?.get(ACCOUNT_ID)).toBe(true);

    releaseFirstRead?.([{ messageId: 'stale-message', folderId: 'inbox' }]);
    await vi.advanceTimersByTimeAsync(1000);

    expect(mocks.getMessage).not.toHaveBeenCalled();
    expect(globalThis.__autoSortDaemonProcessing?.get(ACCOUNT_ID)).toBe(true);
    expect(globalThis.__autoSortDaemonQueues?.get(ACCOUNT_ID)?.length ?? 0).toBe(0);
  });


  it('does not pause a new watcher when an old message fetch fails after reauthorization', async () => {
    let rejectOldFetch: ((error: Error) => void) | undefined;
    const oldFetch = new Promise<never>((_resolve, reject) => {
      rejectOldFetch = reject;
    });
    mocks.getMessage.mockReturnValueOnce(oldFetch);

    await startAutoSortDaemon();
    const firstSubscription = subscription;
    const firstUnsubscribe = mocks.subscribeToUpdates.mock.results[0].value as ReturnType<typeof vi.fn>;

    await firstSubscription({ type: 'message.new', data: { messageId: 'msg-1', folderId: 'inbox' } });
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.getMessage).toHaveBeenCalledTimes(1);

    await firstSubscription({
      type: 'oauth.reauthorization_required',
      data: { accountId: ACCOUNT_ID },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(firstUnsubscribe).toHaveBeenCalled();

    mocks.loadTokens.mockResolvedValue(
      new Map([
        [
          ACCOUNT_ID,
          { accessToken: 'token-2', tokenType: 'Bearer', issuedAt: Date.now() + 1000 },
        ],
      ])
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.subscribeToUpdates).toHaveBeenCalledTimes(2);
    const secondUnsubscribe = mocks.subscribeToUpdates.mock.results[1].value as ReturnType<
      typeof vi.fn
    >;
    expect(isAutoSortAccountPaused(ACCOUNT_ID)).toBe(false);

    rejectOldFetch?.(new OAuthReauthorizationRequiredError());
    await vi.advanceTimersByTimeAsync(1000);

    expect(isAutoSortAccountPaused(ACCOUNT_ID)).toBe(false);
    expect(secondUnsubscribe).not.toHaveBeenCalled();
    expect(globalThis.__autoSortDaemonUnsubscribes?.has(ACCOUNT_ID)).toBe(true);
  });

  it('does not revive a queue from a delayed backlog retry after the account is paused', async () => {
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === `autoSortOverflowEvents:${ACCOUNT_ID}`) {
        throw new Error('storage is unreadable');
      }
      return fallback;
    });

    await startAutoSortDaemon();
    await vi.advanceTimersByTimeAsync(1);

    await subscription({
      type: 'oauth.reauthorization_required',
      data: { accountId: ACCOUNT_ID },
    });
    await vi.advanceTimersByTimeAsync(1000);

    expect(globalThis.__autoSortDaemonQueues?.has(ACCOUNT_ID)).toBe(false);
    const readsAfterPause = mocks.readStorage.mock.calls.length;

    await vi.advanceTimersByTimeAsync(5000);

    expect(globalThis.__autoSortDaemonQueues?.has(ACCOUNT_ID)).toBe(false);
    expect(globalThis.__autoSortDaemonProcessing?.has(ACCOUNT_ID)).toBe(false);
    expect(mocks.readStorage.mock.calls.length).toBe(readsAfterPause);
  });


  it('ignores a late reauthorization event from a previous subscription', async () => {
    await startAutoSortDaemon();
    const firstSubscription = subscription;

    await firstSubscription({
      type: 'oauth.reauthorization_required',
      data: { accountId: ACCOUNT_ID },
    });
    await vi.advanceTimersByTimeAsync(1000);

    mocks.loadTokens.mockResolvedValue(
      new Map([
        [
          ACCOUNT_ID,
          { accessToken: 'token-2', tokenType: 'Bearer', issuedAt: Date.now() + 1000 },
        ],
      ])
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.subscribeToUpdates).toHaveBeenCalledTimes(2);
    const secondUnsubscribe = mocks.subscribeToUpdates.mock.results[1].value as ReturnType<
      typeof vi.fn
    >;
    expect(isAutoSortAccountPaused(ACCOUNT_ID)).toBe(false);

    await firstSubscription({
      type: 'oauth.reauthorization_required',
      data: { accountId: ACCOUNT_ID },
    });
    await vi.advanceTimersByTimeAsync(1000);

    expect(isAutoSortAccountPaused(ACCOUNT_ID)).toBe(false);
    expect(secondUnsubscribe).not.toHaveBeenCalled();
    expect(globalThis.__autoSortDaemonUnsubscribes?.has(ACCOUNT_ID)).toBe(true);
  });

});
