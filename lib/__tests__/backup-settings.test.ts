import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { NextRequest } from 'next/server';
import type { AutoSortRule, SavedFilter } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const ACCOUNT_ID = 'owner@example.test';
const OTHER_ACCOUNT_ID = 'other@example.test';

async function importRoute() {
  const { GET, POST } = await import('@/app/api/backup/route');
  return { GET, POST };
}

async function importSettingsStore() {
  return import('@/lib/settings-store');
}

function restoreRequest(archive: ArrayBuffer): NextRequest {
  const file = {
    size: archive.byteLength,
    arrayBuffer: async () => archive,
  };
  return {
    headers: new Headers(),
    formData: async () => ({ get: () => file }),
  } as unknown as NextRequest;
}

describe('backup settings slot', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-backup-settings-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
    mocks.getSession.mockResolvedValue({ accountId: ACCOUNT_ID });
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
    vi.clearAllMocks();
  });

  it('exports the canonical settings of the current account', async () => {
    const { setAccountSettings } = await importSettingsStore();
    await setAccountSettings(ACCOUNT_ID, {
      signature: 'Best regards',
      theme: 'dark',
      aliases: [{ id: 'alias-1', email: 'alias@example.test', name: 'Alias' }],
    });

    const { GET } = await importRoute();
    const response = await GET();
    expect(response.status).toBe(200);

    const zip = unzipSync(new Uint8Array(await response.arrayBuffer()));
    const settings = JSON.parse(strFromU8(zip['settings.json']!));

    expect(settings).toMatchObject({
      signature: 'Best regards',
      theme: 'dark',
      aliases: [{ id: 'alias-1', email: 'alias@example.test', name: 'Alias' }],
    });
  });

  it('restores settings through the canonical store without touching other accounts', async () => {
    const { setAccountSettings, getAccountSettings } = await importSettingsStore();
    await setAccountSettings(ACCOUNT_ID, { signature: 'Original', theme: 'dark' });
    await setAccountSettings(OTHER_ACCOUNT_ID, { signature: 'Other', theme: 'light' });

    const { GET, POST } = await importRoute();
    const archive = await (await GET()).arrayBuffer();

    await setAccountSettings(ACCOUNT_ID, { signature: 'Changed', theme: 'light' });

    const response = await POST(restoreRequest(archive));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });

    expect(await getAccountSettings(ACCOUNT_ID)).toMatchObject({
      signature: 'Original',
      theme: 'dark',
    });
    expect(await getAccountSettings(OTHER_ACCOUNT_ID)).toMatchObject({
      signature: 'Other',
      theme: 'light',
    });

    vi.resetModules();
    const { getAccountSettings: getAfterRestart } = await importSettingsStore();
    expect(await getAfterRestart(ACCOUNT_ID)).toMatchObject({
      signature: 'Original',
      theme: 'dark',
    });
  });
  it('round-trips auto-sort rules, saved filters, subscriptions and hotkeys', async () => {
    const { saveRules, loadRules } = await import('@/lib/filter-rules-store');
    const { saveFilters, loadFilters } = await import('@/lib/filters-store');
    const { writeStorage, readStorage } = await import('@/lib/storage');

    const rule = {
      id: 'rule-1',
      name: 'Newsletters',
      enabled: true,
      conditions: { logic: 'AND' as const, conditions: [] },
      actions: [{ type: 'moveToFolder', folderId: 'archive' }],
      priority: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as unknown as AutoSortRule;
    const filter = {
      id: 'filter-1',
      name: 'Unread',
      query: 'is:unread',
    } as unknown as SavedFilter;
    const subscription = { id: 'sub-1', senderEmail: 'news@example.test', messageCount: 3 };
    const hotkey = { id: 'hotkey-1', action: 'archive', keys: 'e', enabled: true };

    await saveRules(ACCOUNT_ID, [rule]);
    await saveFilters(ACCOUNT_ID, [filter]);
    await writeStorage(`subscriptions:${ACCOUNT_ID}`, [subscription]);
    await writeStorage(`hotkeys:${ACCOUNT_ID}`, [hotkey]);

    const { GET, POST } = await importRoute();
    const archiveBuffer = await (await GET()).arrayBuffer();
    const files = unzipSync(new Uint8Array(archiveBuffer));
    expect(JSON.parse(strFromU8(files['autoSortRules.json']!))).toEqual([rule]);
    expect(JSON.parse(strFromU8(files['savedFilters.json']!))).toEqual([filter]);
    expect(JSON.parse(strFromU8(files['subscriptions.json']!))).toEqual([subscription]);
    expect(JSON.parse(strFromU8(files['hotkeys.json']!))).toEqual([hotkey]);

    await saveRules(ACCOUNT_ID, []);
    await saveFilters(ACCOUNT_ID, []);
    await writeStorage(`subscriptions:${ACCOUNT_ID}`, []);
    await writeStorage(`hotkeys:${ACCOUNT_ID}`, []);

    const response = await POST(restoreRequest(archiveBuffer));
    expect(response.status).toBe(200);

    await expect(loadRules(ACCOUNT_ID)).resolves.toEqual([rule]);
    await expect(loadFilters(ACCOUNT_ID)).resolves.toEqual([filter]);
    await expect(readStorage(`subscriptions:${ACCOUNT_ID}`, [])).resolves.toEqual([subscription]);
    await expect(readStorage(`hotkeys:${ACCOUNT_ID}`, [])).resolves.toEqual([hotkey]);
  });
  it('omits hotkeys.json when hotkeys were never configured and exports an explicit empty list', async () => {
    const { GET } = await importRoute();
    const { writeStorage } = await import('@/lib/storage');

    const initialFiles = unzipSync(new Uint8Array(await (await GET()).arrayBuffer()));
    expect(initialFiles['hotkeys.json']).toBeUndefined();

    await writeStorage(`hotkeys:${ACCOUNT_ID}`, []);

    const explicitFiles = unzipSync(new Uint8Array(await (await GET()).arrayBuffer()));
    expect(explicitFiles['hotkeys.json']).toBeDefined();
    expect(JSON.parse(strFromU8(explicitFiles['hotkeys.json']!))).toEqual([]);
  });

  it('rejects auto-sort rules with invalid conditions or actions on import', async () => {
    const { saveRules, loadRules } = await import('@/lib/filter-rules-store');
    const validRule = {
      id: 'rule-1',
      name: 'Keep',
      enabled: true,
      conditions: { logic: 'AND', conditions: [] },
      actions: [{ type: 'markToFolder' }],
      priority: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveRules(ACCOUNT_ID, [validRule as never]);

    const archive = zipSync({
      'backup-metadata.json': strToU8(
        JSON.stringify({ accountId: ACCOUNT_ID, backupDate: new Date().toISOString(), version: '1.0' }),
      ),
      'autoSortRules.json': strToU8(
        JSON.stringify([
          { id: 'bad-conditions', name: 'Bad', enabled: true, conditions: null, actions: [] },
          { id: 'bad-actions', name: 'Bad', enabled: true, conditions: { logic: 'AND', conditions: [] }, actions: [null] },
        ]),
      ),
    });
    const { POST } = await importRoute();
    const response = await POST(restoreRequest(archive.buffer));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      restored: 0,
      errors: ['Failed to restore autoSortRules.json'],
    });
    await expect(loadRules(ACCOUNT_ID)).resolves.toEqual([validRule]);
  });
});
