import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getProvider: vi.fn(),
  updateMessageKeywords: vi.fn(),
  removeKeywordFromMessages: vi.fn(),
  getMessages: vi.fn(),
  getMessage: vi.fn(),
  getThread: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({ getMailProviderForAccount: mocks.getProvider }));
vi.mock('@/lib/protected-message-content', () => ({
  protectMessageForDelivery: (message: unknown) => message,
}));

describe('mail label API and keyword-backed routes', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-label-routes-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.getProvider.mockReturnValue({
      updateMessageKeywords: mocks.updateMessageKeywords,
      removeKeywordFromMessages: mocks.removeKeywordFromMessages,
      getMessages: mocks.getMessages,
      getMessage: mocks.getMessage,
      getThread: mocks.getThread,
    });
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('creates, renames, and deletes a label with its native keyword', async () => {
    const { GET, POST } = await import('@/app/api/mail/labels/route');
    const { PUT, DELETE } = await import('@/app/api/mail/labels/[id]/route');

    const createdResponse = await POST(
      new NextRequest('https://app.example.test/api/mail/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Work', color: '#112233' }),
      }),
    );
    expect(createdResponse.status).toBe(200);
    const created = await createdResponse.json();
    expect(created.keyword).toBe('$label_work');

    const renamedResponse = await PUT(
      new NextRequest(`https://app.example.test/api/mail/labels/${created.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Projects' }),
      }),
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(renamedResponse.status).toBe(200);
    expect((await renamedResponse.json()).keyword).toBe('$label_work');

    const deleteResponse = await DELETE(
      new NextRequest(`https://app.example.test/api/mail/labels/${created.id}`, {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(deleteResponse.status).toBe(200);
    expect(mocks.removeKeywordFromMessages).toHaveBeenCalledWith('account-1', '$label_work');

    const labelsResponse = await GET();
    await expect(labelsResponse.json()).resolves.toEqual([]);
  });

  it('rejects blank label names on create and update', async () => {
    const { POST } = await import('@/app/api/mail/labels/route');
    const { PUT } = await import('@/app/api/mail/labels/[id]/route');

    const blankCreate = await POST(
      new NextRequest('https://app.example.test/api/mail/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '   ' }),
      }),
    );
    expect(blankCreate.status).toBe(400);

    const blankUpdate = await PUT(
      new NextRequest('https://app.example.test/api/mail/labels/label-1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '  ' }),
      }),
      { params: Promise.resolve({ id: 'label-1' }) },
    );
    expect(blankUpdate.status).toBe(400);
  });

  it('writes message label changes through one atomic keyword patch', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { POST: updateMessageLabels } =
      await import('@/app/api/mail/messages/[id]/labels/route');

    const workResponse = await createLabelRoute(
      new NextRequest('https://app.example.test/api/mail/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Work', color: '#112233' }),
      }),
    );
    const work = await workResponse.json();
    const urgentResponse = await createLabelRoute(
      new NextRequest('https://app.example.test/api/mail/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Urgent', color: '#445566' }),
      }),
    );
    await urgentResponse.json();

    const response = await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ labelIds: [work.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(200);
    expect(mocks.updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
      remove: ['$label_urgent'],
    });
  });

  it('adds and removes only the requested label without touching others', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { POST: updateMessageLabels } =
      await import('@/app/api/mail/messages/[id]/labels/route');

    const work = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    const urgent = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Urgent', color: '#445566' }),
        }),
      )
    ).json();

    await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ addLabelIds: [work.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );
    expect(mocks.updateMessageKeywords).toHaveBeenLastCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
      remove: [],
    });

    await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ removeLabelIds: [urgent.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );
    expect(mocks.updateMessageKeywords).toHaveBeenLastCalledWith('account-1', 'message-1', {
      add: [],
      remove: ['$label_urgent'],
    });
  });

  it('does not assign a label that is marked as deleting', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { POST: updateMessageLabels } =
      await import('@/app/api/mail/messages/[id]/labels/route');
    const { markLabelDeleting } = await import('@/lib/label-store');

    const label = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    await markLabelDeleting('account-1', label.id);

    const response = await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ addLabelIds: [label.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(200);
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();
  });

  it('does not resurrect a label removed before migration reaches the message', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { POST: updateMessageLabels } =
      await import('@/app/api/mail/messages/[id]/labels/route');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const label = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    const legacy = Object.fromEntries(
      Array.from({ length: 21 }, (_, index) => [`message-${index + 1}`, [label.id]]),
    );
    await writeStorage('messageLabels:account-1', legacy);

    let stateAtRemoval: unknown = null;
    mocks.updateMessageKeywords.mockImplementation(
      async (
        _accountId: string,
        messageId: string,
        changes: { add?: string[]; remove?: string[] },
      ) => {
        if (messageId === 'message-21' && changes.remove?.length) {
          stateAtRemoval = await readStorage('labelKeywordsMigrated:account-1', null);
        }
      },
    );

    const response = await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-21/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ removeLabelIds: [label.id] }),
      }),
      { params: Promise.resolve({ id: 'message-21' }) },
    );
    expect(response.status).toBe(200);
    expect(stateAtRemoval).toEqual(
      expect.objectContaining({
        suppressedByMessageId: { 'message-21': [label.id] },
      }),
    );
    await expect(readStorage('messageLabels:account-1', {})).resolves.toEqual(legacy);

    await migrateLegacyMessageLabels('account-1', mocks.getProvider());
    const additionsForRemovedMessage = mocks.updateMessageKeywords.mock.calls.filter(
      ([, messageId, changes]) =>
        messageId === 'message-21' && changes.add?.includes('$label_work'),
    );
    expect(additionsForRemovedMessage).toEqual([]);
  });

  it('returns a rejected label removal to the migration queue', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { POST: updateMessageLabels } =
      await import('@/app/api/mail/messages/[id]/labels/route');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const label = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    await writeStorage('messageLabels:account-1', { 'message-1': [label.id] });

    let stateAtJmap: unknown = null;
    mocks.updateMessageKeywords.mockImplementation(
      async (
        _accountId: string,
        _messageId: string,
        changes: { add?: string[]; remove?: string[] },
      ) => {
        if (changes.remove?.length) {
          stateAtJmap = await readStorage('labelKeywordsMigrated:account-1', null);
          throw Object.assign(
            new Error(
              'JMAP email set error: server rejected the update of 1 message(s) (e.g. message-1: {"type":"forbidden"})',
            ),
            { code: 'forbidden', type: 'forbidden' },
          );
        }
      },
    );

    const response = await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ removeLabelIds: [label.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(500);
    expect(stateAtJmap).toEqual(
      expect.objectContaining({
        suppressedByMessageId: { 'message-1': [label.id] },
        pendingSuppressions: {
          'message-1': { labelIds: [label.id], startedAt: expect.any(Number) },
        },
      }),
    );
    expect(stateAtJmap).not.toHaveProperty('completedAt');

    const stateAfterFailure = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(stateAfterFailure).not.toHaveProperty('completedAt');
    expect(stateAfterFailure).not.toHaveProperty('suppressedByMessageId');
    expect(stateAfterFailure).not.toHaveProperty('pendingSuppressions');

    await migrateLegacyMessageLabels('account-1', mocks.getProvider());
    expect(mocks.updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
  });

  it('revisits a message after rollback when another label migrated in parallel', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { POST: updateMessageLabels } =
      await import('@/app/api/mail/messages/[id]/labels/route');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const work = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    const urgent = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Urgent', color: '#445566' }),
        }),
      )
    ).json();
    await writeStorage('messageLabels:account-1', {
      'message-1': [work.id, urgent.id],
    });
    mocks.updateMessageKeywords.mockImplementation(
      async (
        _accountId: string,
        _messageId: string,
        changes: { add?: string[]; remove?: string[] },
      ) => {
        if (changes.remove?.length) {
          throw Object.assign(
            new Error(
              'JMAP email set error: server rejected the update of 1 message(s) (e.g. message-1: {"type":"forbidden"})',
            ),
            { code: 'forbidden', type: 'forbidden' },
          );
        }
      },
    );

    const response = await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ removeLabelIds: [work.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(500);
    expect(mocks.updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_urgent'],
    });
    const stateAfterFailure = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(stateAfterFailure?.migratedIds).toEqual([]);
    expect(stateAfterFailure).not.toHaveProperty('suppressedByMessageId');
    expect(stateAfterFailure).not.toHaveProperty('pendingSuppressions');

    await migrateLegacyMessageLabels('account-1', mocks.getProvider());
    expect(mocks.updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
  });

  it('reconciles a stale pending suppression through idempotent keyword removal', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { POST: updateMessageLabels } =
      await import('@/app/api/mail/messages/[id]/labels/route');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const label = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    await writeStorage('messageLabels:account-1', { 'message-1': [label.id] });
    let removeAttempts = 0;
    mocks.updateMessageKeywords.mockImplementation(
      async (
        _accountId: string,
        _messageId: string,
        changes: { add?: string[]; remove?: string[]; [keyword: string]: unknown },
      ) => {
        if (changes.remove?.length || Object.entries(changes).some(([key, value]) => key.startsWith('$label_') && value === null)) {
          removeAttempts += 1;
          if (removeAttempts === 1) {
            throw Object.assign(new Error('fetch failed: ETIMEDOUT'), { code: 'ETIMEDOUT' });
          }
        }
      },
    );

    const response = await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ removeLabelIds: [label.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );

    expect(response.status).toBe(500);
    const stateAfterFailure = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(stateAfterFailure).toEqual(
      expect.objectContaining({
        suppressedByMessageId: { 'message-1': [label.id] },
        pendingSuppressions: {
          'message-1': { labelIds: [label.id], startedAt: expect.any(Number) },
        },
      }),
    );
    expect(stateAfterFailure).not.toHaveProperty('completedAt');

    await migrateLegacyMessageLabels('account-1', mocks.getProvider());

    expect(mocks.updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      $label_work: null,
    });
    expect(removeAttempts).toBe(2);
    const additions = mocks.updateMessageKeywords.mock.calls.filter(
      ([, messageId, changes]) =>
        messageId === 'message-1' && changes.add?.includes('$label_work'),
    );
    expect(additions).toEqual([]);
    const stateAfterReconcile = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(stateAfterReconcile).toEqual(
      expect.objectContaining({
        suppressedByMessageId: { 'message-1': [label.id] },
      }),
    );
    expect(stateAfterReconcile).not.toHaveProperty('pendingSuppressions');
    expect(stateAfterReconcile).toHaveProperty('completedAt');
  });

  it('returns a stale pending suppression to the queue on confirmed JMAP rejection', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { POST: updateMessageLabels } =
      await import('@/app/api/mail/messages/[id]/labels/route');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const label = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    await writeStorage('messageLabels:account-1', { 'message-1': [label.id] });
    let removeAttempts = 0;
    mocks.updateMessageKeywords.mockImplementation(
      async (
        _accountId: string,
        _messageId: string,
        changes: { add?: string[]; remove?: string[]; [keyword: string]: unknown },
      ) => {
        if (changes.remove?.length || Object.entries(changes).some(([key, value]) => key.startsWith('$label_') && value === null)) {
          removeAttempts += 1;
          if (removeAttempts === 1) {
            throw Object.assign(new Error('fetch failed: ECONNRESET'), { code: 'ECONNRESET' });
          }
          throw Object.assign(
            new Error(
              'JMAP email set error: server rejected the update of 1 message(s) (e.g. message-1: {"type":"forbidden"})',
            ),
            { code: 'forbidden', type: 'forbidden' },
          );
        }
      },
    );

    const response = await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ removeLabelIds: [label.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );
    expect(response.status).toBe(500);
    mocks.getMessage.mockResolvedValue({
      id: 'message-1',
      keywords: { $label_work: true },
    });

    await migrateLegacyMessageLabels('account-1', mocks.getProvider());

    expect(mocks.getMessage).toHaveBeenCalledWith('account-1', 'message-1');
    expect(removeAttempts).toBe(2);
    expect(mocks.updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
    const stateAfterReconcile = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(stateAfterReconcile).not.toHaveProperty('suppressedByMessageId');
    expect(stateAfterReconcile).not.toHaveProperty('pendingSuppressions');
    expect(stateAfterReconcile).toHaveProperty('completedAt');
  });

  it('cancels a pending suppression when the same label is added successfully', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { POST: updateMessageLabels } =
      await import('@/app/api/mail/messages/[id]/labels/route');
    const { migrateLegacyMessageLabels } = await import('@/lib/label-migration');
    const { readStorage, writeStorage } = await import('@/lib/storage');

    const label = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    await writeStorage('messageLabels:account-1', { 'message-1': [label.id] });
    mocks.updateMessageKeywords.mockImplementation(
      async (
        _accountId: string,
        _messageId: string,
        changes: { add?: string[]; remove?: string[]; [keyword: string]: unknown },
      ) => {
        const removesKeyword =
          Boolean(changes.remove?.length) ||
          Object.entries(changes).some(([key, value]) => key.startsWith('$label_') && value === null);
        if (removesKeyword) {
          throw Object.assign(new Error('fetch failed: ETIMEDOUT'), { code: 'ETIMEDOUT' });
        }
      },
    );

    const failedRemoval = await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ removeLabelIds: [label.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );
    expect(failedRemoval.status).toBe(500);
    const stateAfterFailure = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(stateAfterFailure).toHaveProperty('pendingSuppressions');
    expect(stateAfterFailure).toHaveProperty('suppressedByMessageId');

    const added = await updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ addLabelIds: [label.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );
    expect(added.status).toBe(200);

    const stateAfterAdd = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(stateAfterAdd).not.toHaveProperty('pendingSuppressions');
    expect(stateAfterAdd).not.toHaveProperty('suppressedByMessageId');

    mocks.updateMessageKeywords.mockClear();
    await migrateLegacyMessageLabels('account-1', mocks.getProvider());
    const removalCalls = mocks.updateMessageKeywords.mock.calls.filter(
      ([, , changes]) =>
        Boolean((changes as { remove?: string[] }).remove?.length) ||
        Object.entries(changes as Record<string, unknown>).some(
          ([key, value]) => key.startsWith('$label_') && value === null,
        ),
    );
    expect(removalCalls).toEqual([]);
  });

  it('bounds how long GET labels waits for pending deleting label cleanup', async () => {
    const { GET, POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { markLabelDeleting } = await import('@/lib/label-store');

    const label = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    await markLabelDeleting('account-1', label.id);

    let release!: () => void;
    mocks.removeKeywordFromMessages.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );

    const startedAt = Date.now();
    const response = await GET();
    const elapsed = Date.now() - startedAt;

    expect(response.status).toBe(200);
    expect(elapsed).toBeLessThan(2400);
    expect(mocks.removeKeywordFromMessages).toHaveBeenCalledWith('account-1', '$label_work');

    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('resumes cleanup for labels left deleting after a restart', async () => {
    const { GET, POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { markLabelDeleting } = await import('@/lib/label-store');
    const { readStorage } = await import('@/lib/storage');

    const label = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    await markLabelDeleting('account-1', label.id);
    mocks.removeKeywordFromMessages.mockResolvedValue(undefined);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(mocks.removeKeywordFromMessages).toHaveBeenCalledWith('account-1', '$label_work');
    await expect(readStorage('labels:account-1', [])).resolves.toEqual([]);
  });

  it('restores a label when its remote keyword cleanup fails', async () => {
    const { GET, POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { DELETE } = await import('@/app/api/mail/labels/[id]/route');

    const label = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    mocks.removeKeywordFromMessages.mockRejectedValue(new Error('JMAP unavailable'));

    const response = await DELETE(
      new NextRequest(`https://app.example.test/api/mail/labels/${label.id}`, {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ id: label.id }) },
    );

    expect(response.status).toBe(500);
    const labels = await (await GET()).json();
    expect(labels).toEqual([expect.objectContaining({ id: label.id, keyword: '$label_work' })]);
  });

  it('serializes label assignment with deletion so no keyword is re-added during cleanup', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { DELETE } = await import('@/app/api/mail/labels/[id]/route');
    const { POST: updateMessageLabels } =
      await import('@/app/api/mail/messages/[id]/labels/route');

    const label = await (
      await createLabelRoute(
        new NextRequest('https://app.example.test/api/mail/labels', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Work', color: '#112233' }),
        }),
      )
    ).json();
    let finishCleanup!: () => void;
    mocks.removeKeywordFromMessages.mockReturnValue(
      new Promise<void>((resolve) => {
        finishCleanup = resolve;
      }),
    );

    const deletePromise = DELETE(
      new NextRequest(`https://app.example.test/api/mail/labels/${label.id}`, {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ id: label.id }) },
    );
    await vi.waitFor(() => expect(mocks.removeKeywordFromMessages).toHaveBeenCalled());

    const assignPromise = updateMessageLabels(
      new NextRequest('https://app.example.test/api/mail/messages/message-1/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ addLabelIds: [label.id] }),
      }),
      { params: Promise.resolve({ id: 'message-1' }) },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();

    finishCleanup();
    await deletePromise;
    const assignResponse = await assignPromise;

    expect(assignResponse.status).toBe(200);
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();
  });

  it('returns labels from native keywords in listings, details, and threads', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { GET: listMessages } = await import('@/app/api/mail/messages/route');
    const { GET: getMessage } = await import('@/app/api/mail/messages/[id]/route');
    const { GET: getThread } = await import('@/app/api/mail/threads/[threadId]/route');

    const labelResponse = await createLabelRoute(
      new NextRequest('https://app.example.test/api/mail/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Work', color: '#112233' }),
      }),
    );
    const label = await labelResponse.json();
    const keywords = { $label_work: true, $seen: true };

    mocks.getMessages.mockResolvedValue({
      messages: [{ id: 'message-1', keywords }],
    });
    mocks.getMessage.mockResolvedValue({
      id: 'message-1',
      keywords,
      body: { text: 'Hello' },
      attachments: [],
    });
    mocks.getThread.mockResolvedValue({
      id: 'thread-1',
      messages: [{ id: 'message-1', keywords, body: { text: 'Hello' }, attachments: [] }],
      total: 1,
      truncated: false,
    });

    const listing = await (
      await listMessages(
        new NextRequest('https://app.example.test/api/mail/messages?folderId=inbox-1'),
      )
    ).json();
    const detail = await (
      await getMessage(
        new NextRequest('https://app.example.test/api/mail/messages/message-1'),
        { params: Promise.resolve({ id: 'message-1' }) },
      )
    ).json();
    const thread = await (
      await getThread(
        new NextRequest('https://app.example.test/api/mail/threads/thread-1'),
        { params: Promise.resolve({ threadId: 'thread-1' }) },
      )
    ).json();

    expect(listing.messages[0].labels).toEqual([label.id]);
    expect(detail.labels).toEqual([label.id]);
    expect(thread.messages[0].labels).toEqual([label.id]);
  });

  it('searches by label on the server with a JMAP hasKeyword filter', async () => {
    const { POST: createLabelRoute } = await import('@/app/api/mail/labels/route');
    const { GET: listMessages } = await import('@/app/api/mail/messages/route');
    const { StalwartJMAPProvider } =
      await import('@/providers/stalwart-jmap/stalwart-provider');

    await createLabelRoute(
      new NextRequest('https://app.example.test/api/mail/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Work', color: '#112233' }),
      }),
    );

    const listEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, total: 0, emails: [] });
    const provider = new StalwartJMAPProvider();
    (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
      .fn()
      .mockResolvedValue({
        getSession: vi.fn().mockResolvedValue({
          primaryAccounts: { mail: 'jmap-account' },
          accounts: { 'jmap-account': {} },
        }),
        getMailboxes: vi.fn().mockResolvedValue([{ id: 'inbox-1', name: 'Inbox', role: 'inbox' }]),
        listEmails,
      });
    mocks.getProvider.mockReturnValue(provider);

    const response = await listMessages(
      new NextRequest(
        'https://app.example.test/api/mail/messages?folderId=inbox&q=tag%3AWork',
      ),
    );

    expect(response.status).toBe(200);
    expect(listEmails).toHaveBeenCalled();
    expect(listEmails.mock.calls[0]![1].filter).toEqual({
      hasKeyword: '$label_work',
      inMailbox: 'inbox-1',
    });
  });
});
