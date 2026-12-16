import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { AutoSortRule } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  checkMatch: vi.fn(),
  applyActions: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/apply-auto-sort-rules', () => ({
  checkMessageMatchesRule: mocks.checkMatch,
  applyRuleActions: mocks.applyActions,
}));

const repoRoot = process.cwd();

// Rules come back from JSON with ISO strings, not Date instances.
const rule = {
  id: 'rule-1',
  name: 'Newsletters',
  enabled: true,
  conditions: { logic: 'AND', conditions: [] },
  actions: [{ type: 'moveToFolder', folderId: 'archive' }],
  priority: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
} as unknown as AutoSortRule;

describe('filter rules store', () => {
  let root: string;
  let dataDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-rules-test-'));
    dataDir = path.join(root, 'storage');
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.resetModules();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.checkMatch.mockResolvedValue(true);
    mocks.applyActions.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    delete process.env.DATA_DIR;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('round-trips rules through homemail.db', async () => {
    const { loadRules, saveRules } = await import('@/lib/filter-rules-store');
    const { readStorage } = await import('@/lib/storage');

    await saveRules('account-1', [rule]);

    await expect(loadRules('account-1')).resolves.toEqual([rule]);
    const stored = await readStorage<Record<string, AutoSortRule[]>>('filter-rules', {});
    expect(stored['account-1']).toHaveLength(1);
    await expect(fs.access(path.join(dataDir, 'filter-rules.json'))).rejects.toThrow();
  });

  it('is what the rules route returns', async () => {
    const { saveRules } = await import('@/lib/filter-rules-store');
    await saveRules('account-1', [rule]);

    const { GET } = await import('@/app/api/mail/filters/rules/route');
    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/filters/rules'),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([rule]);
  });

  it('is what processNewMessage applies', async () => {
    const { saveRules } = await import('@/lib/filter-rules-store');
    await saveRules('account-1', [rule]);

    const { processNewMessage } = await import('@/lib/process-new-message');
    const provider = {
      getFolders: vi.fn().mockResolvedValue([{ id: 'inbox', role: 'inbox' }]),
    };
    await processNewMessage(
      { id: 'message-1', date: '2026-01-02T00:00:00.000Z' } as never,
      'account-1',
      'inbox',
      provider as never,
    );

    expect(mocks.checkMatch).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'message-1' }),
      rule,
      provider,
      'account-1',
      'inbox',
    );
    expect(mocks.applyActions).toHaveBeenCalledWith(
      'message-1',
      rule,
      provider,
      'account-1',
    );
  });

  it('imports the legacy data/filter-rules.json format on first start', async () => {
    await fs.mkdir(path.join(root, 'data'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'data', 'filter-rules.json'),
      JSON.stringify({ 'legacy-account': [rule] }),
      'utf-8',
    );

    const { loadRules } = await import('@/lib/filter-rules-store');

    await expect(loadRules('legacy-account')).resolves.toEqual([rule]);
    await expect(fs.access(path.join(dataDir, 'filter-rules.json'))).rejects.toThrow();
  });

  it('does not resurrect legacy rules for an account whose rules were deleted', async () => {
    await fs.mkdir(path.join(root, 'data'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'data', 'filter-rules.json'),
      JSON.stringify({ 'legacy-account': [rule] }),
      'utf-8',
    );

    const { loadRules, saveRules } = await import('@/lib/filter-rules-store');
    await saveRules('legacy-account', []);

    await expect(loadRules('legacy-account')).resolves.toEqual([]);
  });

  it('keeps rules saved concurrently for different accounts', async () => {
    const { saveRules } = await import('@/lib/filter-rules-store');
    const { readStorage } = await import('@/lib/storage');

    await Promise.all([saveRules('account-1', [rule]), saveRules('account-2', [rule])]);

    const stored = await readStorage<Record<string, AutoSortRule[]>>('filter-rules', {});
    expect(Object.keys(stored).sort()).toEqual(['account-1', 'account-2']);
  });

  it('does not overwrite stored rules it could not read', async () => {
    const corrupt = '{"account-1":';
    const { runStorageWrite } = await import('@/lib/database');
    await runStorageWrite((db) => {
      db.prepare(
        'INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)',
      ).run('filter-rules', corrupt, Date.now());
    });

    const { saveRules } = await import('@/lib/filter-rules-store');

    await expect(saveRules('account-1', [rule])).rejects.toThrow(/filter-rules/);
    const { runStorageRead } = await import('@/lib/database');
    const stored = await runStorageRead((db) => {
      const row = db.prepare('SELECT value FROM storage_slots WHERE key = ?').get('filter-rules') as
        | { value: string }
        | undefined;
      return row?.value;
    });
    expect(stored).toBe(corrupt);
  });

  it('leaves no private copies of the rules file behind', async () => {
    const consumers = [
      'app/api/mail/filters/rules/route.ts',
      'app/api/mail/filters/rules/apply/route.ts',
      'app/api/mail/filters/rules/process-message/route.ts',
      'app/api/mail/archive/route.ts',
      'lib/process-new-message.ts',
      'lib/auto-sort-daemon.ts',
      'scripts/process-auto-sort-rules.ts',
    ];

    for (const consumer of consumers) {
      const source = await fs.readFile(path.join(repoRoot, consumer), 'utf-8');
      expect(source, consumer).not.toContain('filter-rules.json');
      expect(source, consumer).not.toContain('filterRules:');
    }
  });
});
