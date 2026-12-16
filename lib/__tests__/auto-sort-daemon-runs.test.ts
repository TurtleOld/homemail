/**
 * The auto-sort daemon must not overlap its own periodic runs, must keep its
 * in-memory event queue bounded, must keep the folder cache fresh, and must
 * deduplicate pushes under the storage lock.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invalidateCache: vi.fn(),
  loadTokens: vi.fn(),
  readStorage: vi.fn(),
  writeStorage: vi.fn(),
  withStorageLock: vi.fn(),
  getProviderForAccount: vi.fn(),
  subscribeToUpdates: vi.fn(),
  getFolders: vi.fn(),
  getAccount: vi.fn(),
  getMessage: vi.fn(),
  processNewMessage: vi.fn(),
  sendPushNotification: vi.fn(),
  claimNextPendingJob: vi.fn(),
  markJobCompleted: vi.fn(),
  markJobFailed: vi.fn(),
  updateJob: vi.fn(),
  cleanupOldJobs: vi.fn(),
  resetStuckProcessingJobs: vi.fn(),
  loadRules: vi.fn(),
  logWarn: vi.fn(),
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
  withStorageLock: mocks.withStorageLock,
}));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getProviderForAccount,
}));
vi.mock('@/lib/process-new-message', () => ({ processNewMessage: mocks.processNewMessage }));
vi.mock('@/lib/ntfy', () => ({ sendPushNotification: mocks.sendPushNotification }));
vi.mock('@/lib/filter-rules-store', () => ({ loadRules: mocks.loadRules }));
vi.mock('@/lib/filter-job-queue', () => ({
  claimNextPendingJob: mocks.claimNextPendingJob,
  markJobCompleted: mocks.markJobCompleted,
  markJobFailed: mocks.markJobFailed,
  updateJob: mocks.updateJob,
  cleanupOldJobs: mocks.cleanupOldJobs,
  resetStuckProcessingJobs: mocks.resetStuckProcessingJobs,
}));
vi.mock('@/lib/apply-auto-sort-rules', () => ({
  checkMessageMatchesRule: vi.fn(),
  applyRuleActions: vi.fn(),
}));
vi.mock('@/scripts/process-auto-sort-rules', () => ({
  processAutoSortRules: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: mocks.logWarn, error: vi.fn() },
}));

import { startAutoSortDaemon } from '@/lib/auto-sort-daemon';
import { checkMessageMatchesRule } from '@/lib/apply-auto-sort-rules';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

/** Number of events the queue keeps before it starts deferring them. */
const QUEUE_CAPACITY = 200;
/** Number of events the deferred buffer keeps before it drops them. */
const DEFERRED_CAPACITY = 2000;

let subscription: (event: { type: string; data: { messageId: string; folderId: string } }) => Promise<void>;
let store: Record<string, unknown>;
let storageChain: Promise<unknown>;

/**
 * Reads a storage slot as the daemon's bookkeeping left it.
 *
 * Args:
 *   key: Storage key the daemon wrote.
 *
 * Returns:
 *   Stored value, or an empty object when nothing was written.
 */
function storedUnder(key: string): Record<string, number> {
  return (store[key] as Record<string, number> | undefined) ?? {};
}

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
  globalThis.__autoSortDaemonQueueTokens = new Map();
  globalThis.__autoSortDaemonAccountGenerations = new Map();
  globalThis.__legacyAutoSortSieveConfirmedAccounts = undefined;
  (globalThis as { __autoSortPausedAccounts?: Map<string, number> }).__autoSortPausedAccounts =
    new Map();

  mocks.loadTokens.mockResolvedValue(
    new Map([['acc-1', { accessToken: 'access-token', tokenType: 'Bearer' }]])
  );
  store = {};
  mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) =>
    key in store ? structuredClone(store[key]) : fallback
  );
  mocks.writeStorage.mockImplementation(async (key: string, value: unknown) => {
    store[key] = structuredClone(value);
  });
  // Emulates the mutual exclusion of the real lock: two sections that touch the
  // same slot must not interleave their read-modify-write cycles.
  storageChain = Promise.resolve();
  mocks.withStorageLock.mockImplementation((_keys: string[], fn: () => Promise<unknown>) => {
    const section = storageChain.then(() => fn());
    storageChain = section.then(
      () => undefined,
      () => undefined
    );
    return section;
  });
  mocks.subscribeToUpdates.mockImplementation(
    (_accountId: string, handler: typeof subscription) => {
      subscription = handler;
      return vi.fn();
    }
  );
  mocks.getFolders.mockResolvedValue([
    { id: 'inbox', name: 'Inbox', role: 'inbox', unreadCount: 0 },
    { id: 'trash', name: 'Trash', role: 'trash', unreadCount: 0 },
  ]);
  mocks.getAccount.mockResolvedValue({ email: 'user@example.test' });
  mocks.getMessage.mockResolvedValue({
    id: 'msg-1',
    from: { email: 'sender@example.test', name: 'Sender' },
    to: [],
    subject: 'Hi',
    date: new Date(0).toISOString(),
  });
  mocks.processNewMessage.mockResolvedValue(undefined);
  mocks.sendPushNotification.mockResolvedValue(undefined);
  mocks.claimNextPendingJob.mockResolvedValue(undefined);
  mocks.updateJob.mockResolvedValue(undefined);
  mocks.cleanupOldJobs.mockResolvedValue(undefined);
  mocks.resetStuckProcessingJobs.mockResolvedValue(0);
  mocks.loadRules.mockResolvedValue([]);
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
  vi.unstubAllEnvs();
  globalThis.__autoSortDaemonStarted = false;
  globalThis.__autoSortDaemonUnsubscribes = undefined;
  globalThis.__autoSortDaemonQueues = undefined;
  globalThis.__autoSortDaemonProcessing = undefined;
  globalThis.__autoSortDaemonFolderCache = undefined;
  globalThis.__autoSortDaemonDeferredEvents = undefined;
  globalThis.__autoSortDaemonMessageHandlers = undefined;
  globalThis.__autoSortDaemonSpilledBacklog = undefined;
  globalThis.__autoSortDaemonQueueTokens = undefined;
  globalThis.__autoSortDaemonAccountGenerations = undefined;
  globalThis.__legacyAutoSortSieveConfirmedAccounts = undefined;
  (globalThis as { __autoSortPausedAccounts?: Map<string, number> }).__autoSortPausedAccounts =
    undefined;
});

describe('auto-sort daemon periodic runs', () => {
  it('does not poll the job queue while a previous poll is still running', async () => {
    let releasePoll: (() => void) | undefined;
    mocks.claimNextPendingJob.mockReturnValueOnce(
      new Promise((resolve) => {
        releasePoll = () => resolve(undefined);
      })
    );

    await startAutoSortDaemon();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(mocks.claimNextPendingJob).toHaveBeenCalledTimes(1);

    releasePoll?.();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mocks.claimNextPendingJob).toHaveBeenCalledTimes(2);
  });

  it('does not refresh accounts while a previous refresh is still running', async () => {
    await startAutoSortDaemon();
    expect(mocks.loadTokens).toHaveBeenCalledTimes(1);

    mocks.loadTokens.mockReturnValueOnce(new Promise(() => {}));

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mocks.loadTokens).toHaveBeenCalledTimes(2);
  });

  it('returns abandoned filter jobs to the queue on startup and on every poll', async () => {
    await startAutoSortDaemon();
    const atStartup = mocks.resetStuckProcessingJobs.mock.calls.length;
    expect(atStartup).toBeGreaterThanOrEqual(1);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(mocks.resetStuckProcessingJobs.mock.calls.length).toBeGreaterThan(atStartup);
  });

  it('records only a safe message when a filter job fails', async () => {
    mocks.claimNextPendingJob.mockResolvedValueOnce({
      id: 'job-fail',
      accountId: 'acc-1',
      mode: 'preview',
      previewConditions: { logic: 'AND', conditions: [] },
      status: 'processing',
      createdAt: new Date(0),
    });
    mocks.getProviderForAccount.mockReturnValue({
      subscribeToUpdates: mocks.subscribeToUpdates,
      getFolders: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED http://stalwart-internal:8080')),
      getAccount: mocks.getAccount,
      getMessage: mocks.getMessage,
      getMessages: vi.fn(),
    });

    await startAutoSortDaemon();
    await vi.advanceTimersByTimeAsync(10);

    expect(mocks.markJobFailed).toHaveBeenCalledWith('job-fail', 'Failed to process filter job');
  });


  it('defers an apply job back to pending while legacy Sieve cleanup is unconfirmed', async () => {
    mocks.claimNextPendingJob.mockResolvedValueOnce({
      id: 'job-deferred',
      accountId: 'acc-1',
      mode: 'apply',
      ruleId: 'rule-1',
      status: 'processing',
      createdAt: new Date(0),
    });
    mocks.getProviderForAccount.mockReturnValue({
      subscribeToUpdates: mocks.subscribeToUpdates,
      getFolders: mocks.getFolders,
      getAccount: mocks.getAccount,
      getMessage: mocks.getMessage,
      getSieveScriptsWithState: vi.fn().mockRejectedValue(new Error('JMAP temporarily unavailable')),
      deleteSieveScript: vi.fn(),
    });

    const beforeDefer = Date.now();
    await startAutoSortDaemon();
    await vi.advanceTimersByTimeAsync(10);

    expect(mocks.updateJob).toHaveBeenCalledWith(
      'job-deferred',
      expect.objectContaining({ status: 'pending', startedAt: undefined })
    );
    const deferredUpdate = mocks.updateJob.mock.calls.find(([jobId]) => jobId === 'job-deferred')?.[1] as
      | { nextRetryAt?: number }
      | undefined;
    expect(deferredUpdate?.nextRetryAt).toBeGreaterThanOrEqual(beforeDefer + 30_000);
    expect(deferredUpdate?.nextRetryAt).toBeLessThanOrEqual(beforeDefer + 30_000 + 10);
    expect(mocks.markJobFailed).not.toHaveBeenCalled();
    expect(mocks.markJobCompleted).not.toHaveBeenCalled();
  });

  it('fails a manual job instead of completing it when an action needs reauthorization', async () => {
    mocks.claimNextPendingJob.mockResolvedValueOnce({
      id: 'job-reauth',
      accountId: 'acc-1',
      mode: 'apply',
      ruleId: 'rule-1',
      status: 'processing',
      createdAt: new Date(0),
    });
    mocks.loadRules.mockResolvedValue([
      {
        id: 'rule-1',
        name: 'Move to spam',
        enabled: true,
        conditions: { logic: 'AND', conditions: [] },
        actions: [{ type: 'moveToFolder', folderId: 'spam' }],
        priority: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    vi.mocked(checkMessageMatchesRule).mockResolvedValue(true);
    const bulkUpdateMessages = vi
      .fn()
      .mockRejectedValue(new OAuthReauthorizationRequiredError());
    mocks.getProviderForAccount.mockReturnValue({
      subscribeToUpdates: mocks.subscribeToUpdates,
      getFolders: vi.fn().mockResolvedValue([
        { id: 'inbox', name: 'Inbox', role: 'inbox', unreadCount: 0 },
        { id: 'spam', name: 'Spam', role: 'spam', unreadCount: 0 },
      ]),
      getAccount: mocks.getAccount,
      getMessage: mocks.getMessage,
      getMessages: vi.fn().mockResolvedValue({
        messages: [
          {
            id: 'msg-1',
            from: { email: 'sender@example.test' },
            to: [],
            subject: 'Hi',
            snippet: '',
            date: new Date(0),
            flags: { unread: true, starred: false, important: false, hasAttachments: false },
            size: 1,
          },
        ],
      }),
      bulkUpdateMessages,
    });

    await startAutoSortDaemon();
    await vi.advanceTimersByTimeAsync(1000);

    expect(bulkUpdateMessages).toHaveBeenCalled();
    expect(mocks.markJobCompleted).not.toHaveBeenCalled();
    expect(mocks.markJobFailed).toHaveBeenCalledWith(
      'job-reauth',
      'Failed to process filter job'
    );
  });

  it('reloads the folder cache once it expires', async () => {
    await startAutoSortDaemon();
    expect(mocks.getFolders).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(6 * 60_000);

    expect(mocks.getFolders).toHaveBeenCalledTimes(2);
  });
});

describe('auto-sort daemon event queue', () => {
  const EVENTS = QUEUE_CAPACITY + 20;

  /**
   * Emits `EVENTS` new-message events, one per message id.
   */
  function emitBurst(): void {
    for (let i = 0; i < EVENTS; i++) {
      void subscription({ type: 'message.new', data: { messageId: `msg-${i}`, folderId: 'inbox' } });
    }
  }

  it('processes the events that overflow the queue once it drains, in arrival order', async () => {
    mocks.getMessage.mockImplementation(async (_accountId: string, messageId: string) => ({
      id: messageId,
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [],
      subject: 'Hi',
      date: new Date(0).toISOString(),
    }));

    await startAutoSortDaemon();

    emitBurst();
    await vi.advanceTimersByTimeAsync(400_000);

    const processed = mocks.processNewMessage.mock.calls.map(
      (call) => (call[0] as { id: string }).id
    );
    expect(processed).toEqual(Array.from({ length: EVENTS }, (_, i) => `msg-${i}`));
    expect(mocks.logWarn).toHaveBeenCalledWith(
      '[auto-sort-daemon] Event queue is full, deferring the message:',
      expect.objectContaining({ accountId: 'acc-1' })
    );
  });

  it('sorts and pushes an event spilled to disk, without re-sorting the rest', async () => {
    // Every message predates the daemon start, so only the spilled event may be
    // pushed: it was received before the restart without getting its push.
    mocks.getMessage.mockImplementation(async (_accountId: string, messageId: string) => ({
      id: messageId,
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [],
      subject: `Subject ${messageId}`,
      date: new Date(0).toISOString(),
    }));

    await startAutoSortDaemon();

    // The running processor holds one event, the queue the next, the deferred
    // buffer the rest; the following event has nowhere to go but the disk slot.
    for (let i = 0; i < QUEUE_CAPACITY + DEFERRED_CAPACITY + 1; i++) {
      void subscription({ type: 'message.new', data: { messageId: `msg-${i}`, folderId: 'inbox' } });
    }
    void subscription({ type: 'message.new', data: { messageId: 'spilled-1', folderId: 'folder-other' } });

    await vi.advanceTimersByTimeAsync(4_000_000);

    const processed = mocks.processNewMessage.mock.calls.map((call) => ({
      id: (call[0] as { id: string }).id,
      folderId: call[2] as string,
    }));

    expect(mocks.logWarn).toHaveBeenCalledWith(
      '[auto-sort-daemon] Deferred events are full, spilling the message:',
      expect.objectContaining({ accountId: 'acc-1' })
    );
    expect(processed.find((call) => call.id === 'spilled-1')).toEqual({
      id: 'spilled-1',
      folderId: 'folder-other',
    });
    // Both recovered events are pushed even though they predate daemon start.
    expect(mocks.sendPushNotification).toHaveBeenCalledTimes(2);
    expect(mocks.sendPushNotification).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'spilled-1' })
    );
    // Every event is sorted exactly once: the spill replay does not re-run the
    // messages that were already handled.
    expect(processed).toHaveLength(QUEUE_CAPACITY + DEFERRED_CAPACITY + 2);
    expect(new Set(processed.map((call) => call.id)).size).toBe(processed.length);
    // The event leaves the spill slot only after it has been handled.
    expect(storedUnder('autoSortOverflowEvents:acc-1')).toEqual([]);
  }, 60_000);

  it('drains a spill slot left by a previous process when the watcher starts', async () => {
    mocks.getMessage.mockResolvedValue({
      id: 'leftover-1',
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [],
      subject: 'Left over',
      date: new Date(0).toISOString(),
    });
    store['autoSortOverflowEvents:acc-1'] = [
      { messageId: 'leftover-1', folderId: 'folder-old' },
    ];

    await startAutoSortDaemon();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mocks.processNewMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'leftover-1' }),
      'acc-1',
      'folder-old',
      expect.anything()
    );
    expect(mocks.sendPushNotification).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'leftover-1' })
    );
    expect(storedUnder('autoSortOverflowEvents:acc-1')).toEqual([]);
  });

  it('sorts a spilled event once and retries only its failed push', async () => {
    mocks.getMessage.mockResolvedValue({
      id: 'retried-1',
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [],
      subject: 'Flaky push',
      date: new Date(0).toISOString(),
    });
    mocks.sendPushNotification
      .mockRejectedValueOnce(new Error('503 Service Unavailable'))
      .mockResolvedValue(undefined);
    store['autoSortOverflowEvents:acc-1'] = [
      { messageId: 'retried-1', folderId: 'folder-old' },
    ];

    await startAutoSortDaemon();
    // A failed task is followed by a 5 s pause before the retry.
    await vi.advanceTimersByTimeAsync(15_000);

    expect(mocks.processNewMessage).toHaveBeenCalledTimes(1);
    expect(mocks.sendPushNotification).toHaveBeenCalledTimes(2);
    expect(storedUnder('autoSortOverflowEvents:acc-1')).toEqual([]);
  });

  it('does not sort a spilled message that now sits in a system folder', async () => {
    mocks.getMessage.mockResolvedValue({
      id: 'moved-1',
      folderIds: ['trash'],
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [],
      subject: 'Moved to trash',
      date: new Date(0).toISOString(),
    });
    store['autoSortOverflowEvents:acc-1'] = [
      { messageId: 'moved-1', folderId: 'inbox' },
    ];

    await startAutoSortDaemon();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mocks.processNewMessage).not.toHaveBeenCalled();
    expect(storedUnder('autoSortOverflowEvents:acc-1')).toEqual([]);
  });

  it('keeps a spilled event on disk when the folder list cannot be fetched', async () => {
    mocks.getFolders.mockRejectedValue(new Error('folders unavailable'));
    mocks.getMessage.mockResolvedValue({
      id: 'unknown-folder-1',
      folderIds: ['inbox'],
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [],
      subject: 'Folder list is down',
      date: new Date(0).toISOString(),
    });
    store['autoSortOverflowEvents:acc-1'] = [
      { messageId: 'unknown-folder-1', folderId: 'inbox' },
    ];

    await startAutoSortDaemon();
    await vi.advanceTimersByTimeAsync(10_000);

    // Sorting without the roles would ignore that the message sits in a system
    // folder, so it is not attempted at all.
    expect(mocks.processNewMessage).not.toHaveBeenCalled();
    expect(storedUnder('autoSortOverflowEvents:acc-1')).toEqual([
      { messageId: 'unknown-folder-1', folderId: 'inbox' },
    ]);
  });

  it('keeps the push notification of an event that overflowed the queue', async () => {
    mocks.getMessage.mockImplementation(async (_accountId: string, messageId: string) => ({
      id: messageId,
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [],
      subject: `Subject ${messageId}`,
      date: new Date().toISOString(),
    }));

    await startAutoSortDaemon();

    emitBurst();
    await vi.advanceTimersByTimeAsync(400_000);

    expect(mocks.sendPushNotification).toHaveBeenCalledTimes(EVENTS);
  });
});

describe('auto-sort daemon push deduplication', () => {
  it('claims and records a push under the storage lock', async () => {
    mocks.getMessage.mockResolvedValue({
      id: 'msg-1',
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [],
      subject: 'Fresh mail',
      date: new Date().toISOString(),
    });

    await startAutoSortDaemon();
    await subscription({ type: 'message.new', data: { messageId: 'msg-1', folderId: 'inbox' } });
    await vi.advanceTimersByTimeAsync(1000);

    expect(mocks.sendPushNotification).toHaveBeenCalledTimes(1);
    expect(mocks.withStorageLock).toHaveBeenCalledWith(
      expect.arrayContaining(['pushSentMessages_v2', 'pushInFlightMessages_v2']),
      expect.any(Function)
    );
    expect(storedUnder('pushSentMessages_v2')['acc-1:msg-1']).toEqual(expect.any(Number));
  });

  it('does not mark a push as sent when ntfy is not configured', async () => {
    mocks.getMessage.mockResolvedValue({
      id: 'msg-1',
      from: { email: 'sender@example.test', name: 'Sender' },
      to: [],
      subject: 'Unconfigured push',
      date: new Date().toISOString(),
    });
    mocks.sendPushNotification.mockResolvedValue(false);

    await startAutoSortDaemon();
    await subscription({ type: 'message.new', data: { messageId: 'msg-1', folderId: 'inbox' } });
    await vi.advanceTimersByTimeAsync(1000);

    expect(mocks.sendPushNotification).toHaveBeenCalledTimes(1);
    expect(storedUnder('pushSentMessages_v2')['acc-1:msg-1']).toBeUndefined();
    expect(storedUnder('pushInFlightMessages_v2')['acc-1:msg-1']).toBeUndefined();
  });

});
