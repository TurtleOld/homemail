/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { strToU8, zipSync } from 'fflate';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  checkRateLimit: vi.fn(),
  readStorage: vi.fn(),
  writeStorage: vi.fn(),
  setAccountSettings: vi.fn(),
  getMessageIdsByKeyword: vi.fn(),
  updateMessageKeywords: vi.fn(),
  updateMessagesKeywords: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/storage', () => ({
  readStorage: mocks.readStorage,
  writeStorage: mocks.writeStorage,
  withStorageLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@/lib/settings-store', () => ({
  getAccountSettings: vi.fn(),
  setAccountSettings: mocks.setAccountSettings,
}));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { GET, POST } from '@/app/api/backup/route';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

const ACCOUNT_ID = 'account-1';
const LABEL = {
  id: 'label-work',
  name: 'Work',
  color: '#112233',
  keyword: '$label_work',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

/**
 * Builds a compressed backup archive from JSON slots.
 *
 * Args:
 *   slots: Extra archive files keyed by file name.
 *
 * Returns:
 *   The archive bytes.
 */
function archiveOf(slots: Record<string, unknown>): Buffer {
  const zippable: Record<string, Uint8Array> = {
    'backup-metadata.json': strToU8(
      JSON.stringify({
        accountId: ACCOUNT_ID,
        backupDate: '2026-10-30T00:00:00.000Z',
        version: '1.0',
      })
    ),
  };
  for (const [name, value] of Object.entries(slots)) {
    zippable[name] = strToU8(JSON.stringify(value));
  }
  return Buffer.from(zipSync(zippable));
}

/**
 * Wraps archive bytes in a multipart restore request.
 *
 * Args:
 *   body: Compressed archive bytes.
 *
 * Returns:
 *   The restore request.
 */
function restoreRequest(body: Buffer): NextRequest {
  const bytes = new Uint8Array(body.byteLength);
  bytes.set(body);
  const formData = new FormData();
  formData.append('file', new File([bytes], 'backup.zip', { type: 'application/zip' }));
  return new NextRequest('https://app.example.test/api/backup', {
    method: 'POST',
    body: formData,
  });
}

describe('backup restore validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writeStorage.mockReset();
    mocks.getSession.mockResolvedValue({ accountId: ACCOUNT_ID });
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 9, resetAt: 0 });
    mocks.readStorage.mockResolvedValue([]);
    mocks.getMessageIdsByKeyword.mockResolvedValue([]);
    mocks.updateMessageKeywords.mockResolvedValue(undefined);
    mocks.updateMessagesKeywords.mockResolvedValue(undefined);
    mocks.getMailProviderForAccount.mockReturnValue({
      getMessageIdsByKeyword: mocks.getMessageIdsByKeyword,
      updateMessageKeywords: mocks.updateMessageKeywords,
      updateMessagesKeywords: mocks.updateMessagesKeywords,
    });
  });

  it('rejects duplicate maximum-length label names without hanging', async () => {
    const longName = 'a'.repeat(248);
    const longLabels = [
      { ...LABEL, id: 'label-a', name: longName },
      { ...LABEL, id: 'label-b', name: longName },
    ];
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key.startsWith('labels:')) return longLabels;
      return fallback;
    });

    const response = await POST(
      restoreRequest(
        archiveOf({
          'labels.json': longLabels,
          'messageLabels.json': { 'message-1': ['label-a', 'label-b'] },
        })
      )
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      restored: 0,
      errors: ['Failed to restore labels.json'],
    });
    expect(mocks.writeStorage).not.toHaveBeenCalled();
    expect(mocks.getMessageIdsByKeyword).not.toHaveBeenCalled();
  });

  it('rejects a backup with more contacts than the collection limit', async () => {
    const contacts = Array.from({ length: 10_001 }, (_, index) => ({
      id: `contact-${index}`,
      email: `user-${index}@example.test`,
    }));

    const response = await POST(
      restoreRequest(archiveOf({ 'contacts.json': contacts }))
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      restored: 0,
      errors: ['Failed to restore contacts.json'],
    });
    expect(mocks.writeStorage).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid color', { ...LABEL, color: 'red' }],
    ['invalid keyword', { ...LABEL, keyword: 'not-a-label-keyword' }],
    ['deleting flag', { ...LABEL, deleting: true }],
  ])('rejects a label with %s from the archive', async (_label, badLabel) => {
    const response = await POST(
      restoreRequest(archiveOf({ 'labels.json': [badLabel] }))
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      restored: 0,
      errors: ['Failed to restore labels.json'],
    });
    expect(mocks.writeStorage).not.toHaveBeenCalled();
  });

  it('rejects too many managed label keywords before rewriting labels', async () => {
    const existingLabels = Array.from({ length: 1001 }, (_, index) => ({
      ...LABEL,
      id: `label-existing-${index}`,
      name: `Existing ${index}`,
      keyword: `$label_existing_${index}`,
    }));
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key.startsWith('labels:')) return existingLabels;
      if (key.startsWith('labelKeywordsMigrated:')) {
        return {
          completedAt: Date.now(),
          migratedIds: [],
          migratedLabelsByMessageId: {},
          suppressedByMessageId: {},
          pendingSuppressions: {},
        };
      }
      return fallback;
    });

    const response = await POST(
      restoreRequest(
        archiveOf({
          'labels.json': [LABEL],
          'messageLabels.json': { 'message-1': ['label-work'] },
        })
      )
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: 'Failed to apply message labels to JMAP',
      errors: ['Failed to restore messageLabels.json'],
    });
    expect(mocks.writeStorage).not.toHaveBeenCalled();
    expect(mocks.getMessageIdsByKeyword).not.toHaveBeenCalled();
  });

  it.each([
    ['$label_work', '$label_Work'],
    ['$label_Work', '$label_work'],
  ])('reuses stored keyword %s when the archive has %s', async (storedKeyword, importedKeyword) => {
    const existingLabels = [
      { ...LABEL, id: 'label-existing-work', name: 'Existing Work', keyword: storedKeyword },
      ...Array.from({ length: 999 }, (_, index) => ({
        ...LABEL,
        id: `label-prev-${index}`,
        name: `Previous ${index}`,
        keyword: `$label_prev_${index}`,
      })),
    ];
    const restoredLabels = [{ ...LABEL, keyword: importedKeyword }];
    let storedLabels: unknown[] = existingLabels;
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key.startsWith('labels:')) return storedLabels;
      if (key.startsWith('labelKeywordsMigrated:')) {
        return {
          completedAt: Date.now(),
          migratedIds: [],
          migratedLabelsByMessageId: {},
          suppressedByMessageId: {},
          pendingSuppressions: {},
        };
      }
      return fallback;
    });
    mocks.writeStorage.mockImplementationOnce(async (key: string, value: unknown) => {
      if (key.startsWith('labels:')) storedLabels = value as unknown[];
    });
    mocks.getMessageIdsByKeyword.mockImplementation(async (_id, keyword) =>
      keyword === storedKeyword ? ['message-1'] : []
    );

    const response = await POST(
      restoreRequest(
        archiveOf({
          'labels.json': restoredLabels,
          'messageLabels.json': { 'message-1': ['label-work'] },
        })
      )
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });
    expect(mocks.getMessageIdsByKeyword).toHaveBeenCalledTimes(1000);
    expect(mocks.getMessageIdsByKeyword).not.toHaveBeenCalledWith(ACCOUNT_ID, importedKeyword);
    expect(mocks.updateMessagesKeywords).not.toHaveBeenCalled();
    expect(mocks.writeStorage).toHaveBeenCalledWith(`labels:${ACCOUNT_ID}`, [
      { ...LABEL, keyword: storedKeyword },
    ]);
  });

  it('rejects too many label keywords without backfilling a stored label keyword', async () => {
    const existingLabels = [
      { id: 'label-legacy', name: 'Legacy', color: '#112233' },
      ...Array.from({ length: 1000 }, (_, index) => ({
        ...LABEL,
        id: `label-existing-${index}`,
        name: `Existing ${index}`,
        keyword: `$label_existing_${index}`,
      })),
    ];
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key.startsWith('labels:')) return existingLabels;
      if (key.startsWith('labelKeywordsMigrated:')) {
        return {
          completedAt: Date.now(),
          migratedIds: [],
          migratedLabelsByMessageId: {},
          suppressedByMessageId: {},
          pendingSuppressions: {},
        };
      }
      return fallback;
    });

    const response = await POST(
      restoreRequest(
        archiveOf({
          'labels.json': [LABEL],
          'messageLabels.json': { 'message-1': ['label-work'] },
        })
      )
    );

    expect(response.status).toBe(502);
    expect(mocks.writeStorage).not.toHaveBeenCalled();
    expect(mocks.getMailProviderForAccount).not.toHaveBeenCalled();
  });

  it('does not apply messageLabels when labels.json is rejected', async () => {
    const response = await POST(
      restoreRequest(
        archiveOf({
          'labels.json': [{ ...LABEL, color: 'red' }],
          'messageLabels.json': { 'message-1': ['label-work'] },
        })
      )
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      restored: 0,
      errors: ['Failed to restore labels.json'],
    });
    expect(mocks.getMailProviderForAccount).not.toHaveBeenCalled();
    expect(mocks.getMessageIdsByKeyword).not.toHaveBeenCalled();
    expect(mocks.updateMessagesKeywords).not.toHaveBeenCalled();
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();
  });

  it('drops unknown fields from restored labels', async () => {
    const response = await POST(
      restoreRequest(archiveOf({ 'labels.json': [{ ...LABEL, injected: 'ignored' }] }))
    );

    expect(response.status).toBe(200);
    expect(mocks.writeStorage).toHaveBeenCalledWith(`labels:${ACCOUNT_ID}`, [LABEL]);
  });

  it('answers a backup read with 401 when the grant needs reauthorization', async () => {
    mocks.getMessageIdsByKeyword.mockRejectedValue(new OAuthReauthorizationRequiredError());
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key.startsWith('labels:')) return [LABEL];
      if (key.startsWith('labelKeywordsMigrated:')) {
        return { completedAt: Date.now(), migratedIds: [], migratedLabelsByMessageId: {}, suppressedByMessageId: {}, pendingSuppressions: {} };
      }
      return fallback;
    });

    const response = await GET(new NextRequest('https://app.example.test/api/backup'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: 'OAuth authorization required',
      requiresOAuth: true,
    });
  });

  it('applies restored message labels in one batch when the provider supports it', async () => {
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key.startsWith('labels:')) return [LABEL];
      if (key.startsWith('labelKeywordsMigrated:')) {
        return { completedAt: Date.now(), migratedIds: [], migratedLabelsByMessageId: {}, suppressedByMessageId: {}, pendingSuppressions: {} };
      }
      return fallback;
    });
    mocks.getMessageIdsByKeyword.mockImplementation(async (_accountId: string, keyword: string) =>
      keyword === '$label_work' ? ['message-1'] : []
    );
    const messageLabels = {
      'message-1': ['label-work'],
      'message-2': ['label-work'],
    };

    const response = await POST(
      restoreRequest(
        archiveOf({
          'labels.json': [LABEL],
          'messageLabels.json': messageLabels,
        })
      )
    );

    expect(response.status).toBe(200);
    expect(mocks.updateMessagesKeywords).toHaveBeenCalledTimes(1);
    expect(mocks.updateMessagesKeywords).toHaveBeenCalledWith(ACCOUNT_ID, {
      'message-2': { add: ['$label_work'], remove: [] },
    });
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();
  });

  it('skips a message rejected as notFound during batched label restore', async () => {
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key.startsWith('labels:')) return [LABEL];
      if (key.startsWith('labelKeywordsMigrated:')) {
        return { completedAt: Date.now(), migratedIds: [], migratedLabelsByMessageId: {}, suppressedByMessageId: {}, pendingSuppressions: {} };
      }
      return fallback;
    });
    mocks.getMessageIdsByKeyword.mockResolvedValue([]);
    mocks.updateMessagesKeywords.mockRejectedValue(
      Object.assign(new Error('not found'), {
        notUpdated: { 'message-2': { type: 'notFound' } },
      })
    );

    const response = await POST(
      restoreRequest(
        archiveOf({
          'labels.json': [LABEL],
          'messageLabels.json': {
            'message-2': ['label-work'],
            'message-3': ['label-work'],
          },
        })
      )
    );

    expect(response.status).toBe(200);
    expect(mocks.updateMessagesKeywords).toHaveBeenCalledTimes(1);
    expect(mocks.updateMessagesKeywords).toHaveBeenCalledWith(ACCOUNT_ID, {
      'message-2': { add: ['$label_work'], remove: [] },
      'message-3': { add: ['$label_work'], remove: [] },
    });
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();
  });

  it('fails a partial batch without retrying applied entries', async () => {
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key.startsWith('labels:')) return [LABEL];
      if (key.startsWith('labelKeywordsMigrated:')) {
        return { completedAt: Date.now(), migratedIds: [], migratedLabelsByMessageId: {}, suppressedByMessageId: {}, pendingSuppressions: {} };
      }
      return fallback;
    });
    mocks.getMessageIdsByKeyword.mockResolvedValue([]);
    mocks.updateMessagesKeywords.mockRejectedValue(
      Object.assign(new Error('partial failure'), {
        notUpdated: {
          'message-1': { type: 'notFound' },
          'message-2': { type: 'forbidden' },
        },
      })
    );

    const response = await POST(
      restoreRequest(
        archiveOf({
          'labels.json': [LABEL],
          'messageLabels.json': {
            'message-1': ['label-work'],
            'message-2': ['label-work'],
            'message-3': ['label-work'],
          },
        })
      )
    );

    expect(response.status).toBe(502);
    expect(mocks.updateMessagesKeywords).toHaveBeenCalledTimes(1);
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();
  });

  it('propagates an OAuth failure from the batched label update', async () => {
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key.startsWith('labels:')) return [LABEL];
      if (key.startsWith('labelKeywordsMigrated:')) {
        return { completedAt: Date.now(), migratedIds: [], migratedLabelsByMessageId: {}, suppressedByMessageId: {}, pendingSuppressions: {} };
      }
      return fallback;
    });
    mocks.getMessageIdsByKeyword.mockResolvedValue([]);
    mocks.updateMessagesKeywords.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const response = await POST(
      restoreRequest(
        archiveOf({
          'labels.json': [LABEL],
          'messageLabels.json': { 'message-1': ['label-work'] },
        })
      )
    );

    expect(response.status).toBe(401);
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();
  });

  it('propagates an OAuth failure raised during individual retry', async () => {
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) => {
      if (key.startsWith('labels:')) return [LABEL];
      if (key.startsWith('labelKeywordsMigrated:')) {
        return { completedAt: Date.now(), migratedIds: [], migratedLabelsByMessageId: {}, suppressedByMessageId: {}, pendingSuppressions: {} };
      }
      return fallback;
    });
    mocks.getMessageIdsByKeyword.mockResolvedValue([]);
    mocks.updateMessagesKeywords.mockRejectedValue(new Error('JMAP unavailable'));
    mocks.updateMessageKeywords.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const response = await POST(
      restoreRequest(
        archiveOf({
          'labels.json': [LABEL],
          'messageLabels.json': { 'message-1': ['label-work'] },
        })
      )
    );

    expect(response.status).toBe(401);
  });
});
