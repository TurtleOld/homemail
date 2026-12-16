/**
 * How the auto-sort daemon treats an event that came back from the spill slot.
 *
 * Such an event leaves the slot only once it has been handled, which is what
 * keeps a crash from losing it. A failure that can never succeed on a retry must
 * therefore drop it too, or the queue retries it for as long as the slot holds it.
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
  withStorageLock: async (_keys: string[], fn: () => Promise<unknown>) => fn(),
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
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { startAutoSortDaemon } from '@/lib/auto-sort-daemon';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

const ACCOUNT_ID = 'account@example.test';
const SPILL_KEY = `autoSortOverflowEvents:${ACCOUNT_ID}`;

type SpilledEvent = { messageId: string; folderId: string };

let spilledSlot: SpilledEvent[] = [];

describe('auto-sort daemon spilled events', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    globalThis.__autoSortDaemonStarted = false;
    globalThis.__autoSortDaemonUnsubscribes = new Map();
    // A processor left over from an earlier test would swallow this test's
    // drain, since one account has a single processor.
    globalThis.__autoSortDaemonQueues = undefined;
    globalThis.__autoSortDaemonProcessing = undefined;
    globalThis.__autoSortDaemonMessageHandlers = undefined;
    globalThis.__autoSortDaemonFolderCache = undefined;
    globalThis.__autoSortDaemonDeferredEvents = undefined;
    globalThis.__autoSortDaemonSpilledBacklog = undefined;
    globalThis.__autoSortDaemonSpilledAttempts = undefined;
    globalThis.__autoSortDaemonAccountGenerations = new Map();
    (globalThis as { __autoSortPausedAccounts?: Map<string, number> }).__autoSortPausedAccounts =
      new Map();
    spilledSlot = [];

    mocks.loadTokens.mockResolvedValue(
      new Map([[ACCOUNT_ID, { accessToken: 'token', tokenType: 'Bearer' }]])
    );
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key === SPILL_KEY) {
        return spilledSlot.map((event) => ({ ...event }));
      }
      return fallback;
    });
    mocks.writeStorage.mockImplementation(async (key: string, value: unknown) => {
      if (key === SPILL_KEY) {
        spilledSlot = value as SpilledEvent[];
      }
    });
    mocks.subscribeToUpdates.mockReturnValue(vi.fn());
    mocks.getFolders.mockResolvedValue([]);
    mocks.getAccount.mockResolvedValue({ email: ACCOUNT_ID });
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
    globalThis.__autoSortDaemonSpilledAttempts = undefined;
    globalThis.__autoSortDaemonAccountGenerations = undefined;
    (globalThis as { __autoSortPausedAccounts?: Map<string, number> }).__autoSortPausedAccounts =
      undefined;
  });
  it('drops a spilled event whose account needs a new authorization', async () => {
    mocks.getMessage.mockRejectedValue(new OAuthReauthorizationRequiredError());
    spilledSlot = [{ messageId: 'spilled-1', folderId: 'inbox' }];

    await startAutoSortDaemon();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(spilledSlot).toEqual([]);
    expect(mocks.getMessage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(mocks.getMessage).toHaveBeenCalledTimes(1);
  });

  it('gives up on a spilled event that keeps failing and stops retrying it', async () => {
    mocks.getMessage.mockRejectedValue(new Error('provider is down'));
    spilledSlot = [{ messageId: 'spilled-1', folderId: 'inbox' }];

    await startAutoSortDaemon();
    await vi.advanceTimersByTimeAsync(90_000);

    const attempts = mocks.getMessage.mock.calls.length;
    expect(attempts).toBeGreaterThan(1);
    expect(spilledSlot).toEqual([]);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(mocks.getMessage).toHaveBeenCalledTimes(attempts);
  });
});
