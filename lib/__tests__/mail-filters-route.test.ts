import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));

const ACCOUNT_ID = 'account-1';

function post(body: unknown) {
  return new NextRequest('https://app.example.test/api/mail/filters', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function list() {
  return new NextRequest('https://app.example.test/api/mail/filters');
}

function remove(filterId: string) {
  return new NextRequest(`https://app.example.test/api/mail/filters?id=${filterId}`, { method: 'DELETE' });
}

describe('/api/mail/filters storage', () => {
  let root: string;
  let dataDir: string;
  let filtersFile: string;
  let legacyFiltersFile: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-filters-route-test-'));
    dataDir = path.join(root, 'storage');
    filtersFile = path.join(dataDir, 'filters.json');
    legacyFiltersFile = path.join(root, 'data', 'filters.json');
    process.env.DATA_DIR = dataDir;
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.resetModules();
    mocks.getSession.mockResolvedValue({ accountId: ACCOUNT_ID });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
    delete process.env.DATA_DIR;
    vi.clearAllMocks();
  });

  it('keeps filters saved by concurrent requests', async () => {
    const route = await import('@/app/api/mail/filters/route');

    const responses = await Promise.all([
      route.POST(post({ name: 'First', query: 'from:first' })),
      route.POST(post({ name: 'Second', query: 'from:second' })),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const stored = JSON.parse(await fs.readFile(filtersFile, 'utf-8'));
    expect(stored[ACCOUNT_ID].map((filter: { name: string }) => filter.name).sort()).toEqual([
      'First',
      'Second',
    ]);
  });

  it('keeps the filters of other accounts when saving one account', async () => {
    const route = await import('@/app/api/mail/filters/route');
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('filters', { 'account-2': [] });

    await route.POST(post({ name: 'Own', query: 'from:own' }));

    const stored = JSON.parse(await fs.readFile(filtersFile, 'utf-8'));
    expect(Object.keys(stored).sort()).toEqual([ACCOUNT_ID, 'account-2']);
  });

  it('deletes one filter and leaves the rest', async () => {
    const route = await import('@/app/api/mail/filters/route');
    const created = await (await route.POST(post({ name: 'Keep', query: 'from:keep' }))).json();
    const doomed = await (await route.POST(post({ name: 'Drop', query: 'from:drop' }))).json();

    const response = await route.DELETE(remove(doomed.id));
    expect(response.status).toBe(200);

    const filters = await (await route.GET(list())).json();
    expect(filters.map((filter: { id: string }) => filter.id)).toEqual([created.id]);
  });

  it('still rejects an unknown filter id', async () => {
    const route = await import('@/app/api/mail/filters/route');

    const update = await route.POST(post({ id: 'missing', name: 'Nope', query: 'from:nope' }));
    expect(update.status).toBe(404);
    expect(await route.DELETE(remove('missing'))).toHaveProperty('status', 404);
    await expect(fs.readFile(filtersFile, 'utf-8')).rejects.toThrow(/ENOENT/);
  });

  it('picks up filters left at the pre-DATA_DIR location', async () => {
    const legacyFilter = { id: 'legacy-1', name: 'Legacy', query: 'from:legacy' };
    await fs.mkdir(path.dirname(legacyFiltersFile), { recursive: true });
    await fs.writeFile(
      legacyFiltersFile,
      JSON.stringify({ [ACCOUNT_ID]: [legacyFilter] }),
      'utf-8'
    );

    const route = await import('@/app/api/mail/filters/route');

    await expect((await route.GET(list())).json()).resolves.toEqual([legacyFilter]);
    const migrated = JSON.parse(await fs.readFile(filtersFile, 'utf-8'));
    expect(migrated[ACCOUNT_ID]).toEqual([legacyFilter]);
  });

  it('fails instead of starting empty when the legacy file cannot be read', async () => {
    // A directory at the legacy path makes the read fail with EISDIR.
    await fs.mkdir(legacyFiltersFile, { recursive: true });

    const route = await import('@/app/api/mail/filters/route');

    expect((await route.GET(list())).status).toBe(500);
    await expect(fs.readFile(filtersFile, 'utf-8')).rejects.toThrow(/ENOENT/);
  });

  it('fails instead of skipping a legacy file of the wrong shape', async () => {
    await fs.mkdir(path.dirname(legacyFiltersFile), { recursive: true });
    await fs.writeFile(legacyFiltersFile, '[]', 'utf-8');

    const route = await import('@/app/api/mail/filters/route');

    expect((await route.GET(list())).status).toBe(500);
    await expect(fs.readFile(filtersFile, 'utf-8')).rejects.toThrow(/ENOENT/);
  });
});
