import fs from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-scheduled-startup-${process.pid}-${Date.now()}`;
  process.env.DATA_DIR = dataDir;
  process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  return {
    dataDir,
    loadTokens: vi.fn(),
    getProvider: vi.fn(),
  };
});

vi.mock('@/lib/oauth-token-store', () => ({
  OAuthTokenStore: class {
    invalidateCache() {}
    loadTokens() {
      return mocks.loadTokens();
    }
  },
}));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getProvider,
}));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { readStorage, writeStorage } from '@/lib/storage';
import { migrateQueuedScheduledMessages } from '@/lib/scheduled-message-migration';

function tokenMap(accountIds: string[]) {
  return new Map(
    accountIds.map((accountId) => [
      accountId,
      { accountId, accessToken: `token-${accountId}`, tokenType: 'Bearer', issuedAt: Date.now() },
    ]),
  );
}

function legacyMessage(id: string) {
  return {
    id,
    to: ['recipient@example.test'],
    subject: `Queued ${id}`,
    html: '<p>Body</p>',
    sendAt: new Date(Date.now() - 60_000).toISOString(),
  };
}

describe('startup migration of the legacy scheduled queue', () => {
  beforeAll(async () => {
    await fs.mkdir(mocks.dataDir, { recursive: true });
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await writeStorage('allScheduledMessages', {});
    await writeStorage('scheduledMessageMigration', { records: [], mappings: {} });
    mocks.getProvider.mockImplementation((accountId: string) => ({
      sendMessage: vi.fn().mockResolvedValue({
        messageId: `email-${accountId}`,
        submissionId: `submission-${accountId}`,
      }),
      getDelayedSendCapability: vi.fn().mockResolvedValue({
        supported: true,
        maxDelayedSend: 86_400,
        futureRelease: true,
      }),
      deleteDraft: vi.fn().mockResolvedValue(undefined),
    }));
  });

  afterAll(async () => {
    await fs.rm(mocks.dataDir, { recursive: true, force: true });
  });

  it('migrates every queued account that has stored tokens and skips the rest', async () => {
    await writeStorage('allScheduledMessages', {
      'acc-1': [legacyMessage('one')],
      'acc-2': [legacyMessage('two')],
      'acc-3': [legacyMessage('three')],
    });
    mocks.loadTokens.mockResolvedValue(tokenMap(['acc-1', 'acc-2']));

    const migrated = await migrateQueuedScheduledMessages();

    expect(migrated).toEqual(['acc-1', 'acc-2']);
    expect(mocks.getProvider).toHaveBeenCalledWith('acc-1');
    expect(mocks.getProvider).toHaveBeenCalledWith('acc-2');
    expect(mocks.getProvider).not.toHaveBeenCalledWith('acc-3');
    const providers = mocks.getProvider.mock.results.map((result) => result.value);
    expect(providers[0].sendMessage).toHaveBeenCalledOnce();
    expect(providers[1].sendMessage).toHaveBeenCalledOnce();

    const legacy = await readStorage<Record<string, unknown[]>>('allScheduledMessages', {});
    expect(legacy['acc-1']).toBeUndefined();
    expect(legacy['acc-2']).toBeUndefined();
    expect(legacy['acc-3']).toHaveLength(1);
    const store = await readStorage<{ mappings: Record<string, string> }>(
      'scheduledMessageMigration',
      { mappings: {} },
    );
    expect(store.mappings['legacy:one']).toBe('submission-acc-1');
    expect(store.mappings['legacy:two']).toBe('submission-acc-2');
  });

  it('processes imported pending records and recovers sending records after a restart', async () => {
    await writeStorage('scheduledMessageMigration', {
      records: [
        {
          id: 'pending-imported',
          accountId: 'acc-restarted',
          correlationKey: 'legacy:pending-imported',
          to: ['recipient@example.test'],
          subject: 'Pending imported',
          html: '<p>Body</p>',
          sendAt: new Date(Date.now() - 60_000).toISOString(),
          status: 'pending',
        },
        {
          id: 'sending-imported',
          accountId: 'acc-restarted',
          correlationKey: 'legacy:sending-imported',
          to: ['recipient@example.test'],
          subject: 'Sending imported',
          html: '<p>Body</p>',
          sendAt: new Date(Date.now() - 60_000).toISOString(),
          status: 'sending',
          attempt: { startedAt: new Date().toISOString() },
        },
      ],
      mappings: {},
    });
    mocks.loadTokens.mockResolvedValue(tokenMap(['acc-restarted']));

    const migrated = await migrateQueuedScheduledMessages();

    expect(migrated).toEqual(['acc-restarted']);
    expect(mocks.getProvider).toHaveBeenCalledWith('acc-restarted');
    const store = await readStorage<{
      records: Array<{ id: string; status: string }>;
      mappings: Record<string, string>;
    }>('scheduledMessageMigration', { records: [], mappings: {} });
    expect(store.mappings['legacy:pending-imported']).toBe('submission-acc-restarted');
    expect(store.records).toEqual([
      expect.objectContaining({ id: 'sending-imported', status: 'needs_review' }),
    ]);
  });

  it('returns without throwing when OAuth tokens cannot be loaded', async () => {
    await writeStorage('allScheduledMessages', { 'acc-1': [legacyMessage('one')] });
    mocks.loadTokens.mockRejectedValue(new Error('token store unavailable'));

    await expect(migrateQueuedScheduledMessages()).resolves.toEqual([]);
    expect(mocks.getProvider).not.toHaveBeenCalled();
  });

  it('does nothing when there is no legacy queue', async () => {
    mocks.loadTokens.mockResolvedValue(tokenMap([]));

    await expect(migrateQueuedScheduledMessages()).resolves.toEqual([]);
    expect(mocks.loadTokens).not.toHaveBeenCalled();
    expect(mocks.getProvider).not.toHaveBeenCalled();
  });
});
