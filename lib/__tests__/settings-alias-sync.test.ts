/**
 * Synchronization of configured aliases with the mail server.
 *
 * A server refusal to store an alias cannot be answered as a successful
 * settings save: the user would believe the alias exists while the server
 * still rejects mail from that address.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-settings-alias-test-${process.pid}-${Date.now()}`;
  process.env.DATA_DIR = dataDir;
  return {
    dataDir,
    getSession: vi.fn(),
    syncAliases: vi.fn(),
    getMailProviderForAccount: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
});

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { GET, POST } from '@/app/api/settings/route';

function settingsRequest(body: unknown) {
  return new NextRequest('https://app.example.test/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/settings alias synchronization', () => {
  beforeAll(async () => {
    await fs.mkdir(mocks.dataDir, { recursive: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'user@example.test' });
    mocks.getMailProviderForAccount.mockReturnValue({ syncAliases: mocks.syncAliases });
    mocks.syncAliases.mockResolvedValue(undefined);
  });

  afterAll(async () => {
    await fs.rm(mocks.dataDir, { recursive: true, force: true });
  });

  it('reports an Identity/set failure instead of saving settings successfully', async () => {
    mocks.syncAliases.mockRejectedValue(new Error('Identity/set rejected'));

    const response = await POST(
      settingsRequest({
        aliases: [{ id: 'alias-1', email: 'alias@example.test', name: 'Alias' }],
      })
    );

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(await response.json()).toEqual({
      error: 'Failed to synchronize aliases with server',
    });
  });

  it('saves settings successfully when the server accepts the aliases', async () => {
    const response = await POST(
      settingsRequest({
        aliases: [{ id: 'alias-1', email: 'alias@example.test', name: 'Alias' }],
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.syncAliases).toHaveBeenCalledWith('user@example.test', [
      { email: 'alias@example.test', name: 'Alias' },
    ]);
  });
  it('sends only aliases removed from the saved settings for deletion', async () => {
    await POST(
      settingsRequest({
        aliases: [
          { id: 'alias-1', email: 'alias-1@example.test', name: 'Kept' },
          { id: 'alias-old', email: 'alias-old@example.test', name: 'Old' },
        ],
      })
    );
    mocks.syncAliases.mockClear();

    const response = await POST(
      settingsRequest({
        aliases: [
          { id: 'alias-1', email: 'alias-1@example.test', name: 'Kept' },
          { id: 'alias-new', email: 'alias-new@example.test', name: 'New' },
        ],
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.syncAliases).toHaveBeenCalledWith(
      'user@example.test',
      [
        { email: 'alias-1@example.test', name: 'Kept' },
        { email: 'alias-new@example.test', name: 'New' },
      ],
      { removedEmails: expect.arrayContaining(['alias-old@example.test']) }
    );
    const options = mocks.syncAliases.mock.calls.at(-1)?.[2] as { removedEmails: string[] };
    expect(options.removedEmails).not.toContain('alias-1@example.test');
    expect(options.removedEmails).not.toContain('alias-new@example.test');
  });
  it('keeps the previous aliases when synchronization fails so a retry still removes them', async () => {
    await POST(
      settingsRequest({
        aliases: [{ id: 'old', email: 'retry-old@example.test', name: 'Old' }],
      })
    );
    mocks.syncAliases.mockRejectedValue(new Error('Identity/set notDestroyed'));

    const failed = await POST(
      settingsRequest({
        aliases: [{ id: 'new', email: 'retry-new@example.test', name: 'New' }],
      })
    );

    expect(failed.status).toBeGreaterThanOrEqual(500);
    const stored = await (
      await GET(new NextRequest('https://app.example.test/api/settings'))
    ).json();
    expect(stored.aliases).toEqual([
      { id: 'old', email: 'retry-old@example.test', name: 'Old' },
    ]);

    mocks.syncAliases.mockReset();
    mocks.syncAliases.mockResolvedValue(undefined);
    const retry = await POST(
      settingsRequest({
        aliases: [{ id: 'new', email: 'retry-new@example.test', name: 'New' }],
      })
    );

    expect(retry.status).toBe(200);
    expect(mocks.syncAliases).toHaveBeenCalledWith(
      'user@example.test',
      [{ email: 'retry-new@example.test', name: 'New' }],
      { removedEmails: ['retry-old@example.test'] }
    );
  });
  it('serializes concurrent alias synchronizations per account', async () => {
    await POST(
      settingsRequest({
        aliases: [{ id: 'seed', email: 'parallel-seed@example.test', name: 'Seed' }],
      })
    );
    mocks.syncAliases.mockClear();

    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    mocks.syncAliases.mockImplementationOnce(async () => {
      markFirstStarted();
      await gate;
    });

    const firstRequest = POST(
      settingsRequest({
        aliases: [{ id: 'first', email: 'parallel-first@example.test', name: 'First' }],
      })
    );
    await firstStarted;
    const secondRequest = POST(
      settingsRequest({
        aliases: [{ id: 'second', email: 'parallel-second@example.test', name: 'Second' }],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.syncAliases).toHaveBeenCalledTimes(1);
    releaseFirst();
    const [firstResponse, secondResponse] = await Promise.all([firstRequest, secondRequest]);

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    expect(mocks.syncAliases).toHaveBeenCalledTimes(2);
    expect(mocks.syncAliases).toHaveBeenNthCalledWith(
      2,
      'user@example.test',
      [{ email: 'parallel-second@example.test', name: 'Second' }],
      { removedEmails: ['parallel-first@example.test'] }
    );
    const stored = await (
      await GET(new NextRequest('https://app.example.test/api/settings'))
    ).json();
    expect(stored.aliases).toEqual([
      { id: 'second', email: 'parallel-second@example.test', name: 'Second' },
    ]);
  });
});
