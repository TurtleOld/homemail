import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailProvider } from '@/providers/mail-provider';

interface LegacyMessage {
  id: string;
  accountId?: string;
  to?: string[];
  subject?: string;
  html?: string;
  attachments?: Array<{ filename: string; mime: string; data: string; disposition?: 'attachment' | 'inline'; contentId?: string }>;
  sendAt?: string;
  draftId?: string;
  identityId?: string;
  inReplyTo?: string;
  references?: string[];
  requestReadReceipt?: boolean;
  status?: string;
  lastError?: string;
}

function fakeProvider(overrides: Partial<{
  sendMessage: ReturnType<typeof vi.fn>;
  getDelayedSendCapability: ReturnType<typeof vi.fn>;
  deleteDraft: ReturnType<typeof vi.fn>;
}> = {}) {
  const sendMessage =
    overrides.sendMessage ??
    vi.fn().mockResolvedValue({ messageId: 'email-1', submissionId: 'submission-1' });
  const getDelayedSendCapability =
    overrides.getDelayedSendCapability ??
    vi.fn().mockResolvedValue({
      supported: true,
      maxDelayedSend: 86_400,
      futureRelease: true,
    });
  const deleteDraft = overrides.deleteDraft ?? vi.fn().mockResolvedValue(undefined);
  const provider = {
    sendMessage,
    getDelayedSendCapability,
    deleteDraft,
  } as unknown as MailProvider;
  return { provider, sendMessage, getDelayedSendCapability, deleteDraft };
}

describe('legacy scheduled-message migration', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-scheduled-migration-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  async function seedLegacy(messages: LegacyMessage[]) {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('allScheduledMessages', { 'acc-1': messages });
  }

  async function readMigrationStore() {
    const { readStorage } = await import('@/lib/storage');
    return readStorage<{
      records: Array<{ id: string; status: string; lastError?: string; submissionId?: string }>;
      mappings: Record<string, string>;
    }>('scheduledMessageMigration', { records: [], mappings: {} });
  }

  it('submits a due pending message immediately and clears the legacy slot', async () => {
    const { encryptData } = await import('@/lib/storage');
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const { provider, sendMessage, deleteDraft } = fakeProvider();
    await seedLegacy([
      {
        id: 'due-1',
        to: ['recipient@example.test'],
        subject: 'Hello',
        html: encryptData('<p>Encrypted body</p>'),
        sendAt: new Date(Date.now() - 60_000).toISOString(),
        draftId: 'draft-1',
        identityId: 'identity-alias',
        inReplyTo: 'original@example.test',
        references: ['root@example.test', 'original@example.test'],
        attachments: [
          {
            filename: 'inline.png',
            mime: 'image/png',
            data: Buffer.from('png').toString('base64'),
            disposition: 'inline',
            contentId: 'inline@homemail',
          },
        ],
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);

    expect(sendMessage).toHaveBeenCalledWith(
      'acc-1',
      expect.objectContaining({
        to: ['recipient@example.test'],
        html: '<p>Encrypted body</p>',
        identityId: 'identity-alias',
        inReplyTo: 'original@example.test',
        attachments: [
          {
            filename: 'inline.png',
            mime: 'image/png',
            data: Buffer.from('png'),
            disposition: 'inline',
            contentId: 'inline@homemail',
          },
        ],
      })
    );
    expect(sendMessage.mock.calls[0]![1]).not.toHaveProperty('holdUntil');
    expect(deleteDraft).toHaveBeenCalledWith('acc-1', 'draft-1');
    const store = await readMigrationStore();
    expect(store.records).toEqual([]);
    expect(store.mappings['legacy:due-1']).toBe('submission-1');
    const { readStorage } = await import('@/lib/storage');
    await expect(readStorage('allScheduledMessages', {})).resolves.toEqual({});
  });

  it('submits a future pending message with HOLDUNTIL at the saved time', async () => {
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const sendAt = new Date(Date.now() + 120_000).toISOString();
    const { provider, sendMessage } = fakeProvider({
      sendMessage: vi.fn().mockResolvedValue({ messageId: 'email-1', submissionId: 'sub-1' }),
    });
    await seedLegacy([
      {
        id: 'future-1',
        to: ['recipient@example.test'],
        subject: 'Later',
        html: '<p>Body</p>',
        sendAt,
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);

    expect(sendMessage).toHaveBeenCalledWith(
      'acc-1',
      expect.objectContaining({ holdUntil: sendAt })
    );
    const store = await readMigrationStore();
    expect(store.mappings['legacy:future-1']).toBe('sub-1');
  });

  it('keeps the record as needs_review when the provider returns no submission id', async () => {
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const sendMessage = vi.fn().mockResolvedValue('email-1');
    const deleteDraft = vi.fn().mockResolvedValue(undefined);
    const { provider } = fakeProvider({ sendMessage, deleteDraft });
    await seedLegacy([
      {
        id: 'missing-submission-id',
        to: ['recipient@example.test'],
        subject: 'Hello',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() - 60_000).toISOString(),
        draftId: 'draft-1',
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);

    const store = await readMigrationStore();
    expect(store.records).toEqual([
      expect.objectContaining({
        id: 'missing-submission-id',
        status: 'needs_review',
        lastError: expect.stringContaining('submission id'),
      }),
    ]);
    expect(store.mappings['legacy:missing-submission-id']).toBeUndefined();
    expect(deleteDraft).not.toHaveBeenCalled();

    await migrateLegacyScheduledMessages('acc-1', provider);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('retains a future message when the server rejects FUTURERELEASE on submission', async () => {
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const { DelayedSendError } = await import('@/providers/mail-provider');
    const sendMessage = vi
      .fn()
      .mockRejectedValue(
        new DelayedSendError(
          'future-release-unsupported',
          'The mail server rejected delayed sending; enable futureRelease in SMTP settings',
        ),
      );
    const { provider } = fakeProvider({ sendMessage });
    await seedLegacy([
      {
        id: 'smtp-disabled-1',
        to: ['recipient@example.test'],
        subject: 'Later',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() + 120_000).toISOString(),
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);

    const store = await readMigrationStore();
    expect(store.records[0]).toMatchObject({
      id: 'smtp-disabled-1',
      status: 'retained',
      lastError: expect.stringContaining('FUTURERELEASE'),
    });
  });

  it('persists the sending state before EmailSubmission/set and reconciles a lost response', async () => {
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const { SendUnknownError } = await import('@/providers/mail-provider');
    let observedStatus: string | undefined;
    const sendMessage = vi.fn(async () => {
      const { readStorage } = await import('@/lib/storage');
      const store = await readStorage<{
        records: Array<{ id: string; status: string }>;
      }>('scheduledMessageMigration', { records: [] });
      observedStatus = store.records.find((record) => record.id === 'lost-1')?.status;
      throw new SendUnknownError('connection reset');
    });
    const { provider } = fakeProvider({ sendMessage });
    await seedLegacy([
      {
        id: 'lost-1',
        to: ['recipient@example.test'],
        subject: 'Hello',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);

    expect(observedStatus).toBe('sending');
    let store = await readMigrationStore();
    expect(store.records[0]).toMatchObject({ id: 'lost-1', status: 'needs_review' });

    await migrateLegacyScheduledMessages('acc-1', provider);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    store = await readMigrationStore();
    expect(store.records[0]?.status).toBe('needs_review');
  });

  it('parks a provably rejected message as failed and retries it only on request', async () => {
    const {
      migrateLegacyScheduledMessages,
      retryMigratedScheduledMessage,
    } = await import('@/lib/scheduled-message-migration');
    const { SendRejectedError } = await import('@/providers/mail-provider');
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(new SendRejectedError('forbiddenFrom', { code: 'forbiddenFrom' }))
      .mockResolvedValueOnce({ messageId: 'email-2', submissionId: 'submission-2' });
    const { provider } = fakeProvider({ sendMessage });
    await seedLegacy([
      {
        id: 'rejected-1',
        to: ['recipient@example.test'],
        subject: 'Hello',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);
    let store = await readMigrationStore();
    expect(store.records[0]).toMatchObject({
      id: 'rejected-1',
      status: 'failed',
      lastError: 'forbiddenFrom',
    });

    await migrateLegacyScheduledMessages('acc-1', provider);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    await retryMigratedScheduledMessage('acc-1', 'rejected-1');
    await migrateLegacyScheduledMessages('acc-1', provider);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    store = await readMigrationStore();
    expect(store.records).toEqual([]);
  });

  it('marks an uncertain submission failure needs_review instead of failed', async () => {
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const sendMessage = vi
      .fn()
      .mockRejectedValue(new Error('EmailSubmission/set save failed after SMTP handoff'));
    const { provider } = fakeProvider({ sendMessage });
    await seedLegacy([
      {
        id: 'uncertain-1',
        to: ['recipient@example.test'],
        subject: 'Hello',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);

    let store = await readMigrationStore();
    expect(store.records[0]).toMatchObject({
      id: 'uncertain-1',
      status: 'needs_review',
      lastError: expect.stringContaining('may be unknown'),
    });

    await migrateLegacyScheduledMessages('acc-1', provider);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    store = await readMigrationStore();
    expect(store.records[0]?.status).toBe('needs_review');
  });

  it('treats serverFail with validation wording as needs_review, not failed', async () => {
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const { SendUnknownError } = await import('@/providers/mail-provider');
    const sendMessage = vi
      .fn()
      .mockRejectedValue(new SendUnknownError('serverFail: validation failed'));
    const { provider } = fakeProvider({ sendMessage });
    await seedLegacy([
      {
        id: 'validation-text-1',
        to: ['recipient@example.test'],
        subject: 'Hello',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);

    const store = await readMigrationStore();
    expect(store.records[0]).toMatchObject({
      id: 'validation-text-1',
      status: 'needs_review',
    });

    await migrateLegacyScheduledMessages('acc-1', provider);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('retains a future message the account cannot hold and never sends it early', async () => {
    const {
      migrateLegacyScheduledMessages,
      listMigratedScheduledMessages,
    } = await import('@/lib/scheduled-message-migration');
    const { provider, sendMessage } = fakeProvider({
      getDelayedSendCapability: vi.fn().mockResolvedValue({
        supported: false,
        maxDelayedSend: 0,
        futureRelease: false,
        reason: 'future-release-unsupported',
      }),
    });
    await seedLegacy([
      {
        id: 'retained-1',
        to: ['recipient@example.test'],
        subject: 'Later',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() + 120_000).toISOString(),
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);

    expect(sendMessage).not.toHaveBeenCalled();
    const store = await readMigrationStore();
    expect(store.records[0]).toMatchObject({
      id: 'retained-1',
      status: 'retained',
      lastError: expect.stringContaining('FUTURERELEASE'),
    });
    await expect(listMigratedScheduledMessages('acc-1')).resolves.toEqual([
      expect.objectContaining({ id: 'retained-1', status: 'retained' }),
    ]);
  });

  it('retains a message whose delay exceeds maxDelayedSend', async () => {
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const { provider, sendMessage } = fakeProvider({
      getDelayedSendCapability: vi.fn().mockResolvedValue({
        supported: true,
        maxDelayedSend: 30,
        futureRelease: true,
      }),
    });
    await seedLegacy([
      {
        id: 'too-late-1',
        to: ['recipient@example.test'],
        subject: 'Later',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() + 120_000).toISOString(),
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);

    expect(sendMessage).not.toHaveBeenCalled();
    const store = await readMigrationStore();
    expect(store.records[0]).toMatchObject({
      id: 'too-late-1',
      status: 'retained',
      lastError: expect.stringContaining('30'),
    });
  });

  it('recovers an interrupted sending claim and preserves uncertain legacy rows without retrying', async () => {
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const { provider, sendMessage } = fakeProvider();
    await seedLegacy([
      {
        id: 'legacy-sending',
        to: ['recipient@example.test'],
        subject: 'Sending',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() - 60_000).toISOString(),
        status: 'sending',
      },
      {
        id: 'legacy-review',
        to: ['recipient@example.test'],
        subject: 'Review',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() - 60_000).toISOString(),
        status: 'needs_review',
      },
      {
        id: 'legacy-sent',
        to: ['recipient@example.test'],
        subject: 'Sent',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() - 60_000).toISOString(),
        status: 'sent',
      },
    ]);
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('scheduledMessageMigration', {
      records: [
        {
          id: 'interrupted',
          accountId: 'acc-1',
          correlationKey: 'legacy:interrupted',
          to: ['recipient@example.test'],
          subject: 'Interrupted',
          html: '<p>Body</p>',
          sendAt: new Date(Date.now() - 60_000).toISOString(),
          status: 'sending',
          attempt: { startedAt: new Date().toISOString() },
        },
      ],
      mappings: {},
    });

    await migrateLegacyScheduledMessages('acc-1', provider);

    expect(sendMessage).not.toHaveBeenCalled();
    const store = await readMigrationStore();
    expect(store.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'interrupted', status: 'needs_review' }),
        expect.objectContaining({ id: 'legacy-sending', status: 'needs_review' }),
        expect.objectContaining({ id: 'legacy-review', status: 'needs_review' }),
      ])
    );
    expect(store.records.some((record) => record.id === 'legacy-sent')).toBe(false);
  });

  it('marks an undecryptable body failed instead of sending ciphertext', async () => {
    const { encryptData } = await import('@/lib/storage');
    process.env.SESSION_SECRET = 'another-session-secret-at-least-32-characters';
    const foreignBody = encryptData('<p>Old secret body</p>');
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const { provider, sendMessage } = fakeProvider();
    await seedLegacy([
      {
        id: 'foreign-1',
        to: ['recipient@example.test'],
        subject: 'Foreign',
        html: foreignBody,
        sendAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ]);

    await migrateLegacyScheduledMessages('acc-1', provider);

    expect(sendMessage).not.toHaveBeenCalled();
    const store = await readMigrationStore();
    expect(store.records[0]).toMatchObject({
      id: 'foreign-1',
      status: 'failed',
      lastError: expect.stringContaining('decrypt'),
    });
  });

  it('discards a migrated record explicitly', async () => {
    const {
      migrateLegacyScheduledMessages,
      discardMigratedScheduledMessage,
    } = await import('@/lib/scheduled-message-migration');
    const { provider } = fakeProvider({
      getDelayedSendCapability: vi.fn().mockResolvedValue({
        supported: false,
        maxDelayedSend: 0,
        futureRelease: false,
        reason: 'future-release-unsupported',
      }),
    });
    await seedLegacy([
      {
        id: 'discard-1',
        to: ['recipient@example.test'],
        subject: 'Later',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() + 120_000).toISOString(),
      },
    ]);
    await migrateLegacyScheduledMessages('acc-1', provider);

    await discardMigratedScheduledMessage('acc-1', 'discard-1');

    const store = await readMigrationStore();
    expect(store.records).toEqual([]);
  });

  it('stops before the next send after losing the migration lease', async () => {
    const { migrateLegacyScheduledMessages } = await import('@/lib/scheduled-message-migration');
    const { runStorageWrite } = await import('@/lib/database');
    const sendMessage = vi.fn(async () => {
      await runStorageWrite((db) => {
        db.prepare("UPDATE storage_locks SET owner = 'other-owner' WHERE key LIKE 'scheduled-migration:%'").run();
      });
      return { messageId: 'email-1', submissionId: 'sub-1' };
    });
    const { provider } = fakeProvider({ sendMessage });
    await seedLegacy([
      {
        id: 'lease-loss-1',
        to: ['recipient@example.test'],
        subject: 'First',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() - 60_000).toISOString(),
      },
      {
        id: 'lease-loss-2',
        to: ['recipient@example.test'],
        subject: 'Second',
        html: '<p>Body</p>',
        sendAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ]);

    await expect(
      migrateLegacyScheduledMessages('acc-1', provider),
    ).rejects.toMatchObject({ code: 'STORAGE_LEASE_LOST' });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
