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
    globalThis.__legacyAutoSortSieveConfirmedAccounts = undefined;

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
    globalThis.__legacyAutoSortSieveConfirmedAccounts = undefined;
  });

  it('watches every account that holds an OAuth token, not just the first', async () => {
    await startAutoSortDaemon();

    expect(mocks.invalidateCache).toHaveBeenCalled();
    expect(mocks.getProviderForAccount).toHaveBeenCalledWith('first@example.test');
    expect(mocks.getProviderForAccount).toHaveBeenCalledWith('second@example.test');
    expect(mocks.subscribeToUpdates).toHaveBeenCalledWith('first@example.test', expect.any(Function));
    expect(mocks.subscribeToUpdates).toHaveBeenCalledWith('second@example.test', expect.any(Function));
  });

  it('stops watching an account whose token disappeared', async () => {
    const unsubscribes = [vi.fn(), vi.fn()];
    mocks.subscribeToUpdates
      .mockReturnValueOnce(unsubscribes[0])
      .mockReturnValueOnce(unsubscribes[1]);

    await startAutoSortDaemon();
    expect(globalThis.__autoSortDaemonUnsubscribes?.size).toBe(2);

    mocks.loadTokens.mockResolvedValue(
      new Map([['first@example.test', { accessToken: 'first-token', tokenType: 'Bearer' }]])
    );
    await vi.advanceTimersByTimeAsync(60_000);

    expect(unsubscribes[1]).toHaveBeenCalled();
    expect(globalThis.__autoSortDaemonUnsubscribes?.has('second@example.test')).toBe(false);
    expect(globalThis.__autoSortDaemonUnsubscribes?.has('first@example.test')).toBe(true);
    // Nothing drains the spill slot of an account without a watcher any more.
    expect(mocks.writeStorage).toHaveBeenCalledWith('autoSortOverflowEvents:second@example.test', []);
    expect(mocks.writeStorage).not.toHaveBeenCalledWith('autoSortOverflowEvents:first@example.test', []);
  });

  it('stops every watcher once no account holds a token', async () => {
    const unsubscribes = [vi.fn(), vi.fn()];
    mocks.subscribeToUpdates
      .mockReturnValueOnce(unsubscribes[0])
      .mockReturnValueOnce(unsubscribes[1]);

    await startAutoSortDaemon();

    mocks.loadTokens.mockResolvedValue(new Map());
    await vi.advanceTimersByTimeAsync(60_000);

    expect(unsubscribes[0]).toHaveBeenCalled();
    expect(unsubscribes[1]).toHaveBeenCalled();
    expect(globalThis.__autoSortDaemonUnsubscribes?.size).toBe(0);
  });

  it('starts without an account and picks one up when its token arrives', async () => {
    mocks.loadTokens.mockResolvedValue(new Map());

    await startAutoSortDaemon();
    expect(mocks.getProviderForAccount).not.toHaveBeenCalled();

    mocks.loadTokens.mockResolvedValue(
      new Map([['first@example.test', { accessToken: 'first-token', tokenType: 'Bearer' }]])
    );
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mocks.subscribeToUpdates).toHaveBeenCalledWith('first@example.test', expect.any(Function));
  });

  it('removes the active legacy auto-sort Sieve script before watching an account', async () => {
    mocks.loadTokens.mockResolvedValue(
      new Map([['first@example.test', { accessToken: 'first-token', tokenType: 'Bearer' }]])
    );
    const deleteSieveScript = vi.fn().mockResolvedValue(undefined);
    const getSieveScriptsWithState = vi.fn().mockResolvedValue({
      scripts: [
        {
          id: 'legacy-script',
          name: 'mailclient-auto-sort',
          blobId: 'blob-1',
          isActive: true,
          content:
            '# Auto-generated by MailClient\nrequire ["fileinto"];\n\n# Rule: Archive\nif header :contains "Subject" "x" {\n  fileinto "Archive";\n}\n',
        },
        { id: 'user-script', name: 'personal', blobId: 'blob-2', isActive: false, content: 'keep;' },
      ],
      state: 'state-1',
    });
    mocks.getProviderForAccount.mockReturnValue({
      subscribeToUpdates: mocks.subscribeToUpdates,
      getFolders: mocks.getFolders,
      getAccount: mocks.getAccount,
      getMessage: mocks.getMessage,
      getSieveScriptsWithState,
      deleteSieveScript,
    });

    await startAutoSortDaemon();

    expect(deleteSieveScript).toHaveBeenCalledWith('legacy-script', 'first@example.test', {
      state: 'state-1',
      isActive: true,
    });
    expect(deleteSieveScript.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.subscribeToUpdates.mock.invocationCallOrder[0]
    );
  });

  it('retries the legacy Sieve cleanup on the next refresh after a temporary failure', async () => {
    mocks.loadTokens.mockResolvedValue(
      new Map([['first@example.test', { accessToken: 'first-token', tokenType: 'Bearer' }]])
    );
    const getSieveScriptsWithState = vi
      .fn()
      .mockRejectedValueOnce(new Error('JMAP temporarily unavailable'))
      .mockResolvedValueOnce({ scripts: [], state: 'state-1' });
    const deleteSieveScript = vi.fn().mockResolvedValue(undefined);
    mocks.getProviderForAccount.mockReturnValue({
      subscribeToUpdates: mocks.subscribeToUpdates,
      getFolders: mocks.getFolders,
      getAccount: mocks.getAccount,
      getMessage: mocks.getMessage,
      getSieveScriptsWithState,
      deleteSieveScript,
    });

    await startAutoSortDaemon();

    expect(mocks.subscribeToUpdates).not.toHaveBeenCalled();
    expect(mocks.getFolders).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);

    expect(getSieveScriptsWithState).toHaveBeenCalledTimes(2);
    expect(mocks.subscribeToUpdates).toHaveBeenCalledWith('first@example.test', expect.any(Function));
  });

  it('leaves the watchers alone when the token store cannot be read', async () => {
    const unsubscribe = vi.fn();
    mocks.subscribeToUpdates.mockReturnValue(unsubscribe);
    mocks.loadTokens.mockResolvedValue(
      new Map([['first@example.test', { accessToken: 'first-token', tokenType: 'Bearer' }]])
    );

    await startAutoSortDaemon();

    mocks.loadTokens.mockRejectedValue(new Error('storage is unreadable'));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(unsubscribe).not.toHaveBeenCalled();
    expect(globalThis.__autoSortDaemonUnsubscribes?.has('first@example.test')).toBe(true);
  });
});
