import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invalidateCache: vi.fn(),
  loadTokens: vi.fn(),
  readStorage: vi.fn(),
  writeStorage: vi.fn(),
  getProvider: vi.fn(),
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

import { startAutoSortDaemon } from '@/lib/auto-sort-daemon';

describe('auto-sort daemon account discovery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    globalThis.__autoSortDaemonStarted = false;
    globalThis.__autoSortDaemonUnsubscribes = new Map();

    mocks.loadTokens.mockResolvedValue(
      new Map([
        ['first@example.test', { accessToken: 'first-token', tokenType: 'Bearer' }],
        ['second@example.test', { accessToken: 'second-token', tokenType: 'Bearer' }],
      ])
    );
    mocks.readStorage.mockResolvedValue({});
    mocks.writeStorage.mockResolvedValue(undefined);
    mocks.subscribeToUpdates.mockReturnValue(vi.fn());
    mocks.getFolders.mockResolvedValue([]);
    mocks.getAccount.mockResolvedValue({ email: 'user@example.test' });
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
  });

  it('watches every account that holds an OAuth token, not just the first', async () => {
    await startAutoSortDaemon();

    expect(mocks.invalidateCache).toHaveBeenCalled();
    expect(mocks.getProviderForAccount).toHaveBeenCalledWith('first@example.test');
    expect(mocks.getProviderForAccount).toHaveBeenCalledWith('second@example.test');
    expect(mocks.subscribeToUpdates).toHaveBeenCalledWith('first@example.test', expect.any(Function));
    expect(mocks.subscribeToUpdates).toHaveBeenCalledWith('second@example.test', expect.any(Function));
  });
});
