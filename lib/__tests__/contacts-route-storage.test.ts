import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ getSession: vi.fn() }));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));

function postContact(email: string) {
  return new NextRequest('https://app.example.test/api/contacts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
}

describe('contacts API against storage', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-contacts-storage-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'x'.repeat(32);
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    vi.resetModules();
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
    vi.resetAllMocks();
  });

  it('creates the first record when the collection is absent', async () => {
    const { POST } = await import('@/app/api/contacts/route');
    const { readStorage } = await import('@/lib/storage');

    const response = await POST(postContact('first@example.test'));

    expect(response.status).toBe(200);
    const stored = await readStorage<Array<{ email: string }>>('contacts:account-1', []);
    expect(stored).toHaveLength(1);
    expect(stored[0].email).toBe('first@example.test');
    const entries = await fs.readdir(dataDir);
    expect(entries).not.toContain('contacts_account-1.json');
  });

  it('reports an operation error and keeps a corrupt collection intact', async () => {
    const corrupt = '[{"id":"existing","email":"keep@example.test"';
    const { runStorageWrite } = await import('@/lib/database');
    await runStorageWrite((db) => {
      db.prepare(
        'INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)',
      ).run('contacts:account-1', corrupt, Date.now());
    });

    const { POST } = await import('@/app/api/contacts/route');

    const response = await POST(postContact('new@example.test'));

    expect(response.status).toBe(500);
    const stored = await runStorageWrite((db) => {
      const row = db
        .prepare('SELECT value FROM storage_slots WHERE key = ?')
        .get('contacts:account-1') as { value: string } | undefined;
      return row?.value;
    });
    expect(stored).toBe(corrupt);
  });
});
