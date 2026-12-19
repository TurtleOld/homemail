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
  let legacyFiltersFile: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-filters-route-test-'));
    dataDir = path.join(root, 'storage');
    legacyFiltersFile = path.join(root, 'data', 'filters.json');
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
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
    const { readStorage } = await import('@/lib/storage');
    const stored = await readStorage<Record<string, Array<{ name: string }>>>('filters', {});
    expect(stored[ACCOUNT_ID].map((filter) => filter.name).sort()).toEqual([
      'First',
      'Second',
    ]);
  });

  it('keeps the filters of other accounts when saving one account', async () => {
    const route = await import('@/app/api/mail/filters/route');
    const { readStorage, writeStorage } = await import('@/lib/storage');
    await writeStorage('filters', { 'account-2': [] });

    await route.POST(post({ name: 'Own', query: 'from:own' }));

    const stored = await readStorage<Record<string, unknown>>('filters', {});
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

  it('rejects malformed JSON with 400', async () => {
    const route = await import('@/app/api/mail/filters/route');
    const request = new NextRequest('https://app.example.test/api/mail/filters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    });

    const response = await route.POST(request);

    expect(response.status).toBe(400);
  });

  it('still rejects an unknown filter id', async () => {
    const route = await import('@/app/api/mail/filters/route');

    const update = await route.POST(post({ id: 'missing', name: 'Nope', query: 'from:nope' }));
    expect(update.status).toBe(404);
    expect(await route.DELETE(remove('missing'))).toHaveProperty('status', 404);
    const { hasStorageSlot } = await import('@/lib/storage');
    await expect(hasStorageSlot('filters')).resolves.toBe(false);
  });

  it('picks up filters left at the pre-DATA_DIR location', async () => {
    const legacyFilter = { id: 'legacy-1', name: 'Legacy', query: 'from:legacy' };
    await fs.mkdir(path.dirname(legacyFiltersFile), { recursive: true });
    await fs.writeFile(
      legacyFiltersFile,
      JSON.stringify({ [ACCOUNT_ID]: [legacyFilter] }),
      'utf-8',
    );

    const route = await import('@/app/api/mail/filters/route');

    await expect((await route.GET(list())).json()).resolves.toEqual([legacyFilter]);
    await expect(fs.access(path.join(dataDir, 'filters.json'))).rejects.toThrow();
  });

  it('starts empty and keeps an unreadable legacy path instead of crashing', async () => {
    await fs.mkdir(path.dirname(legacyFiltersFile), { recursive: true });
    await fs.mkdir(legacyFiltersFile, { recursive: true });

    const route = await import('@/app/api/mail/filters/route');

    expect((await route.GET(list())).status).toBe(200);
    await expect(route.GET(list()).then((response) => response.json())).resolves.toEqual([]);
  });

  it('keeps a legacy file of the wrong shape in place instead of importing it', async () => {
    await fs.mkdir(path.dirname(legacyFiltersFile), { recursive: true });
    await fs.writeFile(legacyFiltersFile, '[]', 'utf-8');

    const route = await import('@/app/api/mail/filters/route');

    await expect((await route.GET(list())).json()).resolves.toEqual([]);
    await expect(fs.readFile(legacyFiltersFile, 'utf-8')).resolves.toBe('[]');
  });
});
