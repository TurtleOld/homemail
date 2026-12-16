import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  addJob: vi.fn(),
  getMailProviderForAccount: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/filter-job-queue', () => ({ addJob: mocks.addJob }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));

const ACCOUNT_ID = 'account-1';

function post(body: unknown) {
  return new NextRequest('https://app.example.test/api/mail/filters/rules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function list() {
  return new NextRequest('https://app.example.test/api/mail/filters/rules');
}

function remove(ruleId: string) {
  return new NextRequest(`https://app.example.test/api/mail/filters/rules?id=${ruleId}`, {
    method: 'DELETE',
  });
}

function rule(name: string) {
  return {
    name,
    enabled: true,
    conditions: { logic: 'AND', conditions: [] },
    actions: [{ type: 'moveToFolder', folderId: 'archive' }],
  };
}

describe('/api/mail/filters/rules storage', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-rules-route-test-'));
    process.env.DATA_DIR = path.join(root, 'storage');
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.resetModules();
    mocks.getSession.mockResolvedValue({ accountId: ACCOUNT_ID });
    mocks.addJob.mockResolvedValue({ id: 'job-1' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
    delete process.env.DATA_DIR;
    vi.clearAllMocks();
  });

  it('keeps both rules when two requests save for one account at once', async () => {
    const route = await import('@/app/api/mail/filters/rules/route');

    const responses = await Promise.all([
      route.POST(post(rule('First'))),
      route.POST(post(rule('Second'))),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const { readStorage } = await import('@/lib/storage');
    const stored = await readStorage<Record<string, Array<{ name: string }>>>('filter-rules', {});
    expect(stored[ACCOUNT_ID].map((saved) => saved.name).sort()).toEqual([
      'First',
      'Second',
    ]);
  });

  it('deletes one rule and leaves the other', async () => {
    const route = await import('@/app/api/mail/filters/rules/route');
    const saved = await (await route.POST(post(rule('First')))).json();
    await route.POST(post(rule('Second')));

    const response = await route.DELETE(remove(saved.id));
    expect(response.status).toBe(200);

    const rules = await (await route.GET(list())).json();
    expect(rules.map((current: { name: string }) => current.name)).toEqual(['Second']);
  });

  it('rejects an unknown rule id without touching the file', async () => {
    const route = await import('@/app/api/mail/filters/rules/route');

    const update = await route.POST(post({ ...rule('Nope'), id: 'missing' }));
    expect(update.status).toBe(404);
    expect(await route.DELETE(remove('missing'))).toHaveProperty('status', 404);
    const { hasStorageSlot } = await import('@/lib/storage');
    await expect(hasStorageSlot('filter-rules')).resolves.toBe(false);
  });

  it('rejects a rule with a malformed condition', async () => {
    const route = await import('@/app/api/mail/filters/rules/route');

    const response = await route.POST(
      post({
        ...rule('Broken'),
        conditions: {
          logic: 'AND',
          conditions: [{ field: 'not-a-field', operator: 'contains', value: 'x' }],
        },
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.addJob).not.toHaveBeenCalled();
    const { hasStorageSlot } = await import('@/lib/storage');
    await expect(hasStorageSlot('filter-rules')).resolves.toBe(false);
  });

  it('rejects a rule with an unknown action type', async () => {
    const route = await import('@/app/api/mail/filters/rules/route');

    const response = await route.POST(
      post({ ...rule('Broken'), actions: [{ type: 'not-an-action' }] })
    );

    expect(response.status).toBe(400);
    expect(mocks.addJob).not.toHaveBeenCalled();
  });

  it('saves, updates and deletes rules without touching Sieve scripts', async () => {
    const route = await import('@/app/api/mail/filters/rules/route');
    const saved = await (await route.POST(post(rule('First')))).json();

    const update = await route.POST(post({ ...rule('First updated'), id: saved.id }));
    const removal = await route.DELETE(remove(saved.id));

    expect(update.status).toBe(200);
    expect(removal.status).toBe(200);
    expect(mocks.getMailProviderForAccount).not.toHaveBeenCalled();
  });

  it('queues one background job when saving a rule applied to existing messages', async () => {
    const route = await import('@/app/api/mail/filters/rules/route');

    const response = await route.POST(post({ ...rule('Existing'), applyToExisting: true }));
    const saved = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.addJob).toHaveBeenCalledTimes(1);
    expect(mocks.addJob).toHaveBeenCalledWith(ACCOUNT_ID, saved.id);
  });
});
