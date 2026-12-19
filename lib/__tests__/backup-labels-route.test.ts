/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMessageIdsByKeyword: vi.fn(),
  updateMessageKeywords: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: () => ({
    getMessageIdsByKeyword: mocks.getMessageIdsByKeyword,
    updateMessageKeywords: mocks.updateMessageKeywords,
  }),
}));

import { GET, POST } from '@/app/api/backup/route';

describe('/api/backup native label assignments', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-backup-labels-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.updateMessageKeywords.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('builds messageLabels from current JMAP keywords instead of the legacy slot', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { writeStorage } = await import('@/lib/storage');
    const label = await createLabel('account-1', { name: 'Work', color: '#112233' });
    await writeStorage('messageLabels:account-1', {
      'stale-message': [label.id],
    });
    mocks.getMessageIdsByKeyword.mockImplementation(
      async (_accountId: string, keyword: string) =>
        keyword === '$label_work' ? ['message-1', 'message-2'] : [],
    );

    const response = await GET();

    expect(response.status).toBe(200);
    expect(mocks.getMessageIdsByKeyword).toHaveBeenCalledWith('account-1', '$label_work');
    const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
    const messageLabels = JSON.parse(
      Buffer.from(files['messageLabels.json']!).toString('utf8'),
    );
    expect(messageLabels).toEqual({
      'message-1': [label.id],
      'message-2': [label.id],
    });
  });

  it('applies exported messageLabels to JMAP keywords with an exact managed-label delta', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { readStorage, writeStorage } = await import('@/lib/storage');
    const work = await createLabel('account-1', { name: 'Work', color: '#112233' });
    await createLabel('account-1', { name: 'Urgent', color: '#445566' });
    let urgentIds: string[] = [];
    mocks.getMessageIdsByKeyword.mockImplementation(
      async (_accountId: string, keyword: string) => {
        if (keyword === '$label_work') return ['message-1', 'message-2'];
        if (keyword === '$label_urgent') return urgentIds;
        return [];
      },
    );

    const exportResponse = await GET();
    expect(exportResponse.status).toBe(200);
    const archiveBytes = new Uint8Array(await exportResponse.arrayBuffer());
    await createLabel('account-1', { name: 'Later', color: '#778899' });
    await writeStorage('messageLabels:account-1', {
      'rollback-message': [work.id],
    });

    mocks.updateMessageKeywords.mockClear();
    urgentIds = ['message-1'];
    mocks.getMessageIdsByKeyword.mockImplementation(
      async (_accountId: string, keyword: string) => {
        if (keyword === '$label_work') return ['message-1'];
        if (keyword === '$label_urgent') return ['message-1'];
        if (keyword === '$label_later') return ['message-1'];
        return [];
      },
    );

    const formData = new FormData();
    formData.append(
      'file',
      new File([archiveBytes], 'backup.zip', { type: 'application/zip' }),
    );
    const importResponse = await POST(
      new NextRequest('https://app.example.test/api/backup', {
        method: 'POST',
        body: formData,
      }),
    );

    expect(importResponse.status).toBe(200);
    expect(mocks.updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: [],
      remove: expect.arrayContaining(['$label_urgent', '$label_later']),
    });
    expect(mocks.updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-2', {
      add: ['$label_work'],
      remove: [],
    });
    expect(mocks.updateMessageKeywords).toHaveBeenCalledTimes(2);
    await expect(readStorage('messageLabels:account-1', {})).resolves.toEqual({
      'rollback-message': [work.id],
    });
  });

  it('finishes migrating old assignments before restoring the archived labels', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { readStorage, writeStorage } = await import('@/lib/storage');
    const label = await createLabel('account-1', { name: 'Work', color: '#112233' });
    const legacy = { 'message-1': [label.id] };
    await writeStorage('messageLabels:account-1', legacy);

    const keywords = new Set<string>();
    mocks.getMessageIdsByKeyword.mockImplementation(async (_accountId: string, keyword: string) =>
      keywords.has(keyword) ? ['message-1'] : [],
    );
    mocks.updateMessageKeywords.mockImplementation(async (
      _accountId: string,
      _messageId: string,
      changes: { add?: string[]; remove?: string[] },
    ) => {
      for (const keyword of changes.add ?? []) keywords.add(keyword);
      for (const keyword of changes.remove ?? []) keywords.delete(keyword);
    });

    const archive = zipSync({
      'backup-metadata.json': strToU8(JSON.stringify({
        accountId: 'account-1',
        backupDate: new Date().toISOString(),
        version: '1.0',
      })),
      'labels.json': strToU8('[]'),
      'messageLabels.json': strToU8('{}'),
    });
    const formData = new FormData();
    formData.append('file', new File([archive], 'backup.zip', { type: 'application/zip' }));

    const response = await POST(new NextRequest('https://app.example.test/api/backup', {
      method: 'POST',
      body: formData,
    }));

    expect(response.status).toBe(200);
    expect(mocks.updateMessageKeywords).toHaveBeenNthCalledWith(1, 'account-1', 'message-1', {
      add: ['$label_work'],
    });
    expect(keywords.size).toBe(0);
    await expect(readStorage('messageLabels:account-1', {})).resolves.toEqual(legacy);
    await expect(readStorage('labelKeywordsMigrated:account-1', {})).resolves.toEqual(
      expect.objectContaining({ completedAt: expect.any(Number) }),
    );
  });

  it('restores duplicate maximum-length label names with distinct keywords', async () => {
    const longName = 'a'.repeat(100);
    const archive = zipSync({
      'backup-metadata.json': strToU8(JSON.stringify({
        accountId: 'account-1',
        backupDate: new Date().toISOString(),
        version: '1.0',
      })),
      'labels.json': strToU8(JSON.stringify([
        { id: 'label-a', name: longName, color: '#112233' },
        { id: 'label-b', name: longName, color: '#445566' },
      ])),
      'messageLabels.json': strToU8('{}'),
    });
    const formData = new FormData();
    formData.append('file', new File([archive], 'backup.zip', { type: 'application/zip' }));

    const response = await POST(
      new NextRequest('https://app.example.test/api/backup', {
        method: 'POST',
        body: formData,
      })
    );

    expect(response.status).toBe(200);
    const { readStorage } = await import('@/lib/storage');
    const stored = await readStorage<Array<{ id: string; keyword?: string }>>(
      'labels:account-1',
      []
    );
    const keywords = stored.map((label) => label.keyword);
    expect(keywords).toHaveLength(2);
    expect(new Set(keywords).size).toBe(2);
    expect(keywords.every((keyword) => keyword && keyword.length <= 255)).toBe(true);
  });

  it('returns an error instead of an incomplete archive when JMAP label lookup fails', async () => {
    const { createLabel } = await import('@/lib/label-store');
    await createLabel('account-1', { name: 'Work', color: '#112233' });
    mocks.getMessageIdsByKeyword.mockRejectedValue(new Error('JMAP unavailable'));

    const response = await GET();

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
  });

  it('skips messages reported as notFound and fails the import on other JMAP errors', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const label = await createLabel('account-1', { name: 'Work', color: '#112233' });
    const archive = zipSync({
      'backup-metadata.json': strToU8(
        JSON.stringify({
          accountId: 'account-1',
          backupDate: new Date().toISOString(),
          version: '1.0',
        }),
      ),
      'labels.json': strToU8(JSON.stringify([label])),
      'messageLabels.json': strToU8(JSON.stringify({ 'message-1': [label.id] })),
    });
    const buildRequest = () => {
      const formData = new FormData();
      formData.append(
        'file',
        new File([archive], 'backup.zip', { type: 'application/zip' }),
      );
      return new NextRequest('https://app.example.test/api/backup', {
        method: 'POST',
        body: formData,
      });
    };

    mocks.updateMessageKeywords.mockRejectedValueOnce(
      Object.assign(new Error('not found'), {
        notUpdated: { 'message-1': { type: 'notFound' } },
      }),
    );
    const skipped = await POST(buildRequest());
    expect(skipped.status).toBe(200);

    mocks.updateMessageKeywords.mockRejectedValueOnce(new Error('JMAP unavailable'));
    const failed = await POST(buildRequest());
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual(
      expect.objectContaining({
        error: 'Failed to apply message labels to JMAP',
      }),
    );
  });
});
