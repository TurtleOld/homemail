import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('label store and legacy keyword migration', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-labels-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('stores metadata with a unique keyword and keeps it stable across renames', async () => {
    const { createLabel, loadLabels, updateLabel } = await import('@/lib/label-store');
    const { readStorage } = await import('@/lib/storage');

    const first = await createLabel('account-1', { name: 'Work', color: '#112233' });
    const second = await createLabel('account-1', { name: 'Work', color: '#445566' });

    expect(first.keyword).toBe('$label_work');
    expect(second.keyword).toBe('$label_work_2');

    const renamed = await updateLabel('account-1', first.id, { name: 'Projects' });
    expect(renamed?.keyword).toBe('$label_work');

    const stored = await readStorage<Array<{ id: string; keyword?: string }>>(
      'labels:account-1',
      [],
    );
    expect(stored).toEqual([
      expect.objectContaining({ id: first.id, keyword: '$label_work' }),
      expect.objectContaining({ id: second.id, keyword: '$label_work_2' }),
    ]);
    await expect(loadLabels('account-1')).resolves.toEqual([
      expect.objectContaining({ id: first.id, name: 'Projects', keyword: '$label_work' }),
      expect.objectContaining({ id: second.id, keyword: '$label_work_2' }),
    ]);
  });

  it('backfills a keyword for stored labels created before keywords existed', async () => {
    const { loadLabels } = await import('@/lib/label-store');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    await writeStorage('labels:account-1', [
      { id: 'label-1', name: 'Работа', createdAt: new Date(), updatedAt: new Date() },
    ]);

    const labels = await loadLabels('account-1');

    expect(labels[0]?.keyword).toBe('$label_rabota');
    const stored = await readStorage<Array<{ keyword?: string }>>('labels:account-1', []);
    expect(stored[0]?.keyword).toBe('$label_rabota');
  });

  it('maps message keywords back to known label ids', async () => {
    const { labelsFromKeywords } = await import('@/lib/label-store');

    const labels = [
      { id: 'label-work', name: 'Work', keyword: '$label_work', createdAt: new Date(), updatedAt: new Date() },
      { id: 'label-urgent', name: 'Urgent', keyword: '$label_urgent', createdAt: new Date(), updatedAt: new Date() },
    ];

    expect(
      labelsFromKeywords(
        {
          $label_work: true,
          $label_urgent: false,
          $seen: true,
          $label_external: true,
        },
        labels,
      ),
    ).toEqual(['label-work']);
    expect(labelsFromKeywords(undefined, labels)).toEqual([]);
  });

  it('resolves label names and ids in tag search conditions to native keywords', async () => {
    const { resolveLabelFilterGroup, resolveLabelSearchFilter } = await import('@/lib/label-store');

    const labels = [
      { id: 'label-1', name: 'Работа', keyword: '$label_rabota', createdAt: new Date(), updatedAt: new Date() },
    ];
    const filter = resolveLabelSearchFilter(
      {
        filterGroup: {
          logic: 'AND',
          conditions: [{ field: 'tags', operator: 'contains', value: 'Работа' }],
        },
      },
      labels,
    );

    expect(filter?.filterGroup).toEqual({
      logic: 'AND',
      conditions: [{ field: 'tags', operator: 'contains', value: '$label_rabota' }],
    });
    expect(
      resolveLabelFilterGroup(
        {
          logic: 'OR',
          conditions: [{ field: 'tags', operator: 'in', value: ['label-1', 'Other'] }],
        },
        labels,
      ),
    ).toEqual({
      logic: 'OR',
      conditions: [{ field: 'tags', operator: 'in', value: ['$label_rabota', 'Other'] }],
    });
  });

  it('migrates legacy messageLabels once into native keywords', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    const urgent = await createLabel('account-1', { name: 'Urgent' });
    await writeStorage('messageLabels:account-1', {
      'message-1': [work.id, urgent.id],
      'message-2': ['missing-label'],
    });

    const updateMessageKeywords = vi.fn().mockResolvedValue(undefined);
    const provider = { updateMessageKeywords } as never;

    await migrateLegacyMessageLabels('account-1', provider);
    await migrateLegacyMessageLabels('account-1', provider);

    expect(updateMessageKeywords).toHaveBeenCalledTimes(1);
    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_work', '$label_urgent'],
    });
  });

  it('migrates a legacy label whose metadata had no keyword yet', async () => {
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { writeStorage, readStorage } = await import('@/lib/storage');

    await writeStorage('labels:account-1', [
      { id: 'label-1', name: 'Работа', createdAt: new Date(), updatedAt: new Date() },
    ]);
    await writeStorage('messageLabels:account-1', { 'message-1': ['label-1'] });

    const updateMessageKeywords = vi.fn().mockResolvedValue(undefined);
    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);

    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_rabota'],
    });
    const stored = await readStorage<Array<{ keyword?: string }>>('labels:account-1', []);
    expect(stored[0]?.keyword).toBe('$label_rabota');
  });

  it('retries a temporarily failed message on the next request and stops after success', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', { 'message-1': [work.id] });

    const updateMessageKeywords = vi
      .fn()
      .mockRejectedValueOnce(new Error('server down'))
      .mockResolvedValue(undefined);
    await expect(
      migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never),
    ).resolves.toBeUndefined();
    expect(updateMessageKeywords).toHaveBeenCalledTimes(1);

    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);
    expect(updateMessageKeywords).toHaveBeenCalledTimes(2);

    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);
    expect(updateMessageKeywords).toHaveBeenCalledTimes(2);
  });

  it('persists progress for migrated messages while retrying only failed ones', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', {
      'message-1': [work.id],
      'message-2': [work.id],
    });

    const updateMessageKeywords = vi.fn(async (_accountId: string, messageId: string) => {
      if (messageId === 'message-1') {
        throw new Error('temporary failure');
      }
    });

    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);
    expect(updateMessageKeywords).toHaveBeenCalledTimes(2);

    updateMessageKeywords.mockClear();
    updateMessageKeywords.mockResolvedValue(undefined);
    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);

    expect(updateMessageKeywords).toHaveBeenCalledTimes(1);
    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
  });

  it('bounds each migration request to one batch and resumes on the next access', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    const assignments = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`message-${index + 1}`, [work.id]]),
    );
    await writeStorage('messageLabels:account-1', assignments);

    const updateMessageKeywords = vi.fn().mockResolvedValue(undefined);
    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);
    expect(updateMessageKeywords.mock.calls.length).toBeLessThan(30);
    expect(updateMessageKeywords.mock.calls.length).toBeGreaterThan(0);

    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);
    expect(updateMessageKeywords).toHaveBeenCalledTimes(30);

    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);
    expect(updateMessageKeywords).toHaveBeenCalledTimes(30);
  });

  it('shares one in-flight migration between parallel callers', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    const assignments = Object.fromEntries(
      Array.from({ length: 21 }, (_, index) => [`message-${index + 1}`, [work.id]]),
    );
    await writeStorage('messageLabels:account-1', assignments);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const updateMessageKeywords = vi
      .fn()
      .mockReturnValueOnce(gate)
      .mockResolvedValue(undefined);
    const provider = { updateMessageKeywords } as never;

    const first = migrateLegacyMessageLabels('account-1', provider);
    await vi.waitFor(() => expect(updateMessageKeywords).toHaveBeenCalledTimes(1));
    const second = migrateLegacyMessageLabels('account-1', provider);

    expect(second).toBe(first);
    release();
    await Promise.all([first, second]);
    expect(updateMessageKeywords).toHaveBeenCalledTimes(20);
  });

  it('lets a reader stop waiting for slow migration while the batch continues', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const {
      migrateLegacyMessageLabels,
      waitForLegacyMessageLabelsMigration,
    } = await import('@/lib/label-migration');
    const { writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', { 'message-1': [work.id] });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const updateMessageKeywords = vi.fn().mockReturnValueOnce(gate);
    const provider = { updateMessageKeywords } as never;

    const background = migrateLegacyMessageLabels('account-1', provider);
    await vi.waitFor(() => expect(updateMessageKeywords).toHaveBeenCalledTimes(1));

    const startedAt = Date.now();
    await waitForLegacyMessageLabelsMigration('account-1', provider, 20);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(updateMessageKeywords).toHaveBeenCalledTimes(1);

    release();
    await background;
  });

  it('advances past deleted messages reported as notFound', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    const assignments = Object.fromEntries(
      Array.from({ length: 21 }, (_, index) => [`message-${index + 1}`, [work.id]]),
    );
    await writeStorage('messageLabels:account-1', assignments);

    const updateMessageKeywords = vi.fn(async (_accountId: string, messageId: string) => {
      if (messageId === 'message-21') {
        return;
      }
      const error = new Error(
        `JMAP email set error: server rejected the update of 1 message(s) (e.g. ${messageId}: {"type":"notFound"})`,
      );
      Object.assign(error, { notUpdated: { [messageId]: { type: 'notFound' } } });
      throw error;
    });
    const provider = { updateMessageKeywords } as never;

    await migrateLegacyMessageLabels('account-1', provider);
    await migrateLegacyMessageLabels('account-1', provider);

    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-21', {
      add: ['$label_work'],
    });
  });

  it('removes an in-flight keyword when its label was marked deleting meanwhile', async () => {
    const { createLabel, markLabelDeleting, removeInactiveLabelKeywords } = await import(
      '@/lib/label-store'
    );
    const label = await createLabel('account-1', { name: 'Work' });
    await markLabelDeleting('account-1', label.id);
    const updateMessageKeywords = vi.fn().mockResolvedValue(undefined);

    await removeInactiveLabelKeywords(
      'account-1',
      { updateMessageKeywords } as never,
      'message-1',
      ['$label_work'],
    );

    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: [],
      remove: ['$label_work'],
    });
  });

  it('reconciles pending suppressions left by a previous process', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', { 'message-1': [work.id] });
    await writeStorage('labelKeywordsMigrated:account-1', {
      migratedIds: [],
      suppressedByMessageId: { 'message-1': [work.id] },
      pendingSuppressions: {
        'message-1': { labelIds: [work.id], startedAt: Date.now() - 60_000 },
      },
      updatedAt: Date.now() - 60_000,
    });

    const updateMessageKeywords = vi.fn().mockResolvedValue(undefined);

    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);

    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      $label_work: null,
    });
    const state = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(state).toEqual(
      expect.objectContaining({ suppressedByMessageId: { 'message-1': [work.id] } }),
    );
    expect(state).not.toHaveProperty('pendingSuppressions');
    expect(state).toHaveProperty('completedAt');
  });

  it('does not mark a message deleted from notFound text in an error message', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', { 'message-1': [work.id] });
    const updateMessageKeywords = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('JMAP method error: server failed {"type":"notFound"} in message text'),
      )
      .mockResolvedValue(undefined);

    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);

    const state = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(state?.migratedIds ?? []).not.toContain('message-1');
    expect(state?.completedAt).toBeUndefined();

    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);
    expect(updateMessageKeywords).toHaveBeenLastCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
  });

  it('confirms a rejected stale suppression when the migrated message no longer has the keyword', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', { 'message-1': [work.id] });
    await writeStorage('labelKeywordsMigrated:account-1', {
      migratedIds: ['message-1'],
      migratedLabelsByMessageId: { 'message-1': [work.id] },
      suppressedByMessageId: { 'message-1': [work.id] },
      pendingSuppressions: {
        'message-1': { labelIds: [work.id], startedAt: Date.now() - 60_000 },
      },
    });
    const updateMessageKeywords = vi.fn().mockRejectedValue(
      Object.assign(
        new Error(
          'JMAP email set error: server rejected the update of 1 message(s) (e.g. message-1: {"type":"forbidden"})',
        ),
        { notUpdated: { 'message-1': { type: 'forbidden' } } },
      ),
    );
    const getMessage = vi.fn().mockResolvedValue({
      id: 'message-1',
      keywords: { $seen: true },
    });

    await migrateLegacyMessageLabels('account-1', {
      updateMessageKeywords,
      getMessage,
    } as never);

    expect(getMessage).toHaveBeenCalledWith('account-1', 'message-1');
    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      $label_work: null,
    });
    expect(updateMessageKeywords).not.toHaveBeenCalledWith(
      'account-1',
      'message-1',
      expect.objectContaining({ add: ['$label_work'] }),
    );
    const state = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(state).toEqual(
      expect.objectContaining({ suppressedByMessageId: { 'message-1': [work.id] } }),
    );
    expect(state).not.toHaveProperty('pendingSuppressions');
    expect(state).toHaveProperty('completedAt');
  });

  it('rolls back a stale removal when only another label of the message was migrated', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    const urgent = await createLabel('account-1', { name: 'Urgent' });
    await writeStorage('messageLabels:account-1', {
      'message-1': [work.id, urgent.id],
    });
    await writeStorage('labelKeywordsMigrated:account-1', {
      migratedIds: ['message-1'],
      migratedLabelsByMessageId: { 'message-1': [urgent.id] },
      suppressedByMessageId: { 'message-1': [work.id] },
      pendingSuppressions: {
        'message-1': { labelIds: [work.id], startedAt: Date.now() - 60_000 },
      },
    });
    const updateMessageKeywords = vi.fn(
      async (_accountId: string, _messageId: string, changes: Record<string, unknown>) => {
        if ('$label_work' in changes) {
          throw Object.assign(
            new Error(
              'JMAP email set error: server rejected the update of 1 message(s) (e.g. message-1: {"type":"forbidden"})',
            ),
            { notUpdated: { 'message-1': { type: 'forbidden' } } },
          );
        }
      },
    );
    const getMessage = vi.fn().mockResolvedValue({
      id: 'message-1',
      keywords: { $label_urgent: true },
    });

    await migrateLegacyMessageLabels('account-1', {
      updateMessageKeywords,
      getMessage,
    } as never);

    expect(getMessage).toHaveBeenCalledWith('account-1', 'message-1');
    expect(updateMessageKeywords).toHaveBeenLastCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
    const state = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(state).not.toHaveProperty('suppressedByMessageId');
    expect(state).not.toHaveProperty('pendingSuppressions');
    expect(state).toEqual(
      expect.objectContaining({
        migratedIds: ['message-1'],
      }),
    );
    expect(
      (state as { migratedLabelsByMessageId: Record<string, string[]> })
        .migratedLabelsByMessageId['message-1'],
    ).toEqual(expect.arrayContaining([work.id, urgent.id]));
    expect(state).toHaveProperty('completedAt');
  });

  it('rolls back a rejected stale suppression when the message was not migrated yet', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', { 'message-1': [work.id] });
    await writeStorage('labelKeywordsMigrated:account-1', {
      migratedIds: [],
      suppressedByMessageId: { 'message-1': [work.id] },
      pendingSuppressions: {
        'message-1': { labelIds: [work.id], startedAt: Date.now() - 60_000 },
      },
    });
    const updateMessageKeywords = vi.fn(async (_accountId: string, _messageId: string, changes: Record<string, unknown>) => {
      if ('$label_work' in changes) {
        throw Object.assign(
          new Error(
            'JMAP email set error: server rejected the update of 1 message(s) (e.g. message-1: {"type":"forbidden"})',
          ),
          { notUpdated: { 'message-1': { type: 'forbidden' } } },
        );
      }
    });
    const getMessage = vi.fn().mockResolvedValue({
      id: 'message-1',
      keywords: { $seen: true },
    });

    await migrateLegacyMessageLabels('account-1', {
      updateMessageKeywords,
      getMessage,
    } as never);

    expect(getMessage).toHaveBeenCalledWith('account-1', 'message-1');
    expect(updateMessageKeywords).toHaveBeenLastCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
    const state = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(state).not.toHaveProperty('suppressedByMessageId');
    expect(state).not.toHaveProperty('pendingSuppressions');
    expect(state).toEqual(expect.objectContaining({ migratedIds: ['message-1'] }));
    expect(state).toHaveProperty('completedAt');
  });

  it('rolls back a rejected stale suppression only while the keyword is still present', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', { 'message-1': [work.id] });
    await writeStorage('labelKeywordsMigrated:account-1', {
      migratedIds: [],
      suppressedByMessageId: { 'message-1': [work.id] },
      pendingSuppressions: {
        'message-1': { labelIds: [work.id], startedAt: Date.now() - 60_000 },
      },
    });
    const updateMessageKeywords = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(
          new Error(
            'JMAP email set error: server rejected the update of 1 message(s) (e.g. message-1: {"type":"forbidden"})',
          ),
          { notUpdated: { 'message-1': { type: 'forbidden' } } },
        ),
      )
      .mockResolvedValue(undefined);
    const getMessage = vi.fn().mockResolvedValue({
      id: 'message-1',
      keywords: { $label_work: true },
    });

    await migrateLegacyMessageLabels('account-1', {
      updateMessageKeywords,
      getMessage,
    } as never);

    expect(getMessage).toHaveBeenCalledWith('account-1', 'message-1');
    expect(updateMessageKeywords).toHaveBeenLastCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
    const state = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(state).not.toHaveProperty('suppressedByMessageId');
    expect(state).not.toHaveProperty('pendingSuppressions');
    expect(state).toHaveProperty('completedAt');
  });

  it('treats HTTP 404 from the JMAP endpoint as a temporary migration failure', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', { 'message-1': [work.id] });
    const updateMessageKeywords = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('JMAP request failed: 404 Not Found'), { status: 404 }),
      )
      .mockResolvedValue(undefined);

    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);

    const state = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(state?.migratedIds ?? []).not.toContain('message-1');
    expect(state?.completedAt).toBeUndefined();
    expect(updateMessageKeywords).toHaveBeenCalledTimes(1);

    await migrateLegacyMessageLabels('account-1', { updateMessageKeywords } as never);
    expect(updateMessageKeywords).toHaveBeenLastCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
  });

  it('preserves a pending suppression written while a batch is in flight', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const {
      migrateLegacyMessageLabels,
      suppressLegacyLabelsForMessage,
    } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', {
      'message-1': [work.id],
      'message-2': [work.id],
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const updateMessageKeywords = vi.fn().mockReturnValueOnce(gate).mockResolvedValue(undefined);
    const migration = migrateLegacyMessageLabels('account-1', {
      updateMessageKeywords,
    } as never);
    await vi.waitFor(() => expect(updateMessageKeywords).toHaveBeenCalledTimes(1));

    await suppressLegacyLabelsForMessage('account-1', 'message-2', [work.id]);
    release();
    await migration;

    const state = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(state).toEqual(
      expect.objectContaining({
        migratedIds: ['message-1'],
        suppressedByMessageId: { 'message-2': [work.id] },
        pendingSuppressions: {
          'message-2': { labelIds: [work.id], startedAt: expect.any(Number) },
        },
      }),
    );
    expect(state).not.toHaveProperty('completedAt');
  });

  it('counts a confirmed pending suppression as migration progress', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { ensureLegacyMessageLabelsMigrated } = await import('@/lib/label-migration');
    const { writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', {
      'message-1': [work.id],
      'message-2': [work.id],
    });
    await writeStorage('labelKeywordsMigrated:account-1', {
      migratedIds: [],
      suppressedByMessageId: { 'message-1': [work.id] },
      pendingSuppressions: {
        'message-1': { labelIds: [work.id], startedAt: Date.now() - 60_000 },
      },
    });
    let failAddOnce = true;
    const updateMessageKeywords = vi.fn(
      async (_accountId: string, _messageId: string, changes: Record<string, unknown>) => {
        if ('add' in changes && failAddOnce) {
          failAddOnce = false;
          throw new Error('temporary failure');
        }
      },
    );

    await expect(
      ensureLegacyMessageLabelsMigrated('account-1', { updateMessageKeywords } as never),
    ).resolves.toBeUndefined();
    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-2', {
      add: ['$label_work'],
    });
  });

  it('counts a rolled back pending suppression as migration progress', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { ensureLegacyMessageLabelsMigrated } = await import('@/lib/label-migration');
    const { writeStorage } = await import('@/lib/storage');

    const work = await createLabel('account-1', { name: 'Work' });
    await writeStorage('messageLabels:account-1', { 'message-2': [work.id] });
    await writeStorage('labelKeywordsMigrated:account-1', {
      migratedIds: [],
      suppressedByMessageId: { 'message-1': [work.id] },
      pendingSuppressions: {
        'message-1': { labelIds: [work.id], startedAt: Date.now() - 60_000 },
      },
    });
    let failAddOnce = true;
    const updateMessageKeywords = vi.fn(
      async (_accountId: string, _messageId: string, changes: Record<string, unknown>) => {
        if ('$label_work' in changes) {
          throw Object.assign(
            new Error(
              'JMAP email set error: server rejected the update of 1 message(s) (e.g. message-1: {"type":"forbidden"})',
            ),
            { notUpdated: { 'message-1': { type: 'forbidden' } } },
          );
        }
        if ('add' in changes && failAddOnce) {
          failAddOnce = false;
          throw new Error('temporary failure');
        }
      },
    );
    const getMessage = vi.fn().mockResolvedValue({
      id: 'message-1',
      keywords: { $label_work: true },
    });

    await expect(
      ensureLegacyMessageLabelsMigrated('account-1', {
        updateMessageKeywords,
        getMessage,
      } as never),
    ).resolves.toBeUndefined();
    expect(updateMessageKeywords).toHaveBeenLastCalledWith('account-1', 'message-2', {
      add: ['$label_work'],
    });
  });

  it('resolves an explicit keyword before a display name that looks like one', async () => {
    const { resolveLabelKeywordValue } = await import('@/lib/label-store');
    const labels = [
      {
        id: 'label-1',
        name: '$label_urgent',
        keyword: '$label_work',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: 'label-2',
        name: 'Work',
        keyword: '$label_urgent',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    expect(resolveLabelKeywordValue('$label_urgent', labels)).toBe('$label_urgent');
    expect(resolveLabelKeywordValue('label-1', labels)).toBe('$label_work');
    expect(resolveLabelKeywordValue('$label_unknown', labels)).toBe('$label_unknown');
  });
});
