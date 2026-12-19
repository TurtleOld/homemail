import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ getSession: vi.fn() }));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));

function search(query: string) {
  return new NextRequest(
    `https://app.example.test/api/contacts/search?q=${encodeURIComponent(query)}`,
  );
}

describe('contacts search through the SQLite index', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-contacts-search-test-'));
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

  it('orders prefix matches before substring matches and scopes by account', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('contacts:account-1', [
      { id: '1', email: 'other@example.test', name: 'Alice Substring', createdAt: '', updatedAt: '' },
      { id: '2', email: 'alice@example.test', name: 'Alice', createdAt: '', updatedAt: '' },
      { id: '3', email: 'bob@example.test', name: 'Alice Boss', createdAt: '', updatedAt: '' },
    ]);
    await writeStorage('contacts:account-2', [
      { id: '4', email: 'alice-other@example.test', name: 'Alice Other', createdAt: '', updatedAt: '' },
    ]);

    const { GET } = await import('@/app/api/contacts/search/route');
    const response = await GET(search('alice'));

    expect(response.status).toBe(200);
    const contacts = (await response.json()) as Array<{ id: string }>;
    expect(contacts.map((contact) => contact.id)).toEqual(['2', '3', '1']);
  });

  it('matches names, ignores case, and treats % and _ literally', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('contacts:account-1', [
      { id: '1', email: 'one@example.test', name: 'Alice 100% Real', createdAt: '', updatedAt: '' },
      { id: '2', email: 'two@example.test', name: 'Alice 1000', createdAt: '', updatedAt: '' },
      { id: '3', email: 'three@example.test', name: 'Under_score', createdAt: '', updatedAt: '' },
      { id: '4', email: 'four@example.test', name: 'UnderXscore', createdAt: '', updatedAt: '' },
    ]);

    const { GET } = await import('@/app/api/contacts/search/route');

    const percent = (await (await GET(search('100%'))).json()) as Array<{ id: string }>;
    expect(percent.map((contact) => contact.id)).toEqual(['1']);

    const underscore = (await (await GET(search('under_s'))).json()) as Array<{ id: string }>;
    expect(underscore.map((contact) => contact.id)).toEqual(['3']);
  });

  it('reflects updates and deletions', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('contacts:account-1', [
      { id: '1', email: 'old@example.test', name: 'Old', createdAt: '', updatedAt: '' },
    ]);
    await writeStorage('contacts:account-1', [
      { id: '2', email: 'new@example.test', name: 'New', createdAt: '', updatedAt: '' },
    ]);

    const { GET } = await import('@/app/api/contacts/search/route');
    const oldResults = (await (await GET(search('old'))).json()) as Array<{ id: string }>;
    const newResults = (await (await GET(search('new'))).json()) as Array<{ id: string }>;
    expect(oldResults).toEqual([]);
    expect(newResults.map((contact) => contact.id)).toEqual(['2']);
  });

  it('uses code points rather than UTF-16 units for the trigram threshold', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('contacts:account-1', [
      { id: '1', email: 'cat@example.test', name: '🐱xy', createdAt: '', updatedAt: '' },
    ]);

    const { GET } = await import('@/app/api/contacts/search/route');
    const contacts = (await (await GET(search('🐱x'))).json()) as Array<{ id: string }>;

    expect(contacts.map((contact) => contact.id)).toEqual(['1']);
  });

  it('matches dotted capital I through the lowercased FTS index', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('contacts:account-1', [
      { id: '1', email: 'ipek@example.test', name: 'İpek', createdAt: '', updatedAt: '' },
    ]);

    const { GET } = await import('@/app/api/contacts/search/route');
    const contacts = (await (await GET(search('İpe'))).json()) as Array<{ id: string }>;

    expect(contacts.map((contact) => contact.id)).toEqual(['1']);
  });

  it('clears the contacts_fts index when the contacts slot becomes empty', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('contacts:account-1', [
      { id: '1', email: 'alice@example.test', name: 'Alice', createdAt: '', updatedAt: '' },
    ]);
    await writeStorage('contacts:account-1', []);

    const { runStorageRead } = await import('@/lib/database');
    const { searchContactsIndex } = await import('@/lib/contacts-index');
    const counts = await runStorageRead((db) => ({
      contacts: (db.prepare('SELECT COUNT(*) AS count FROM contacts WHERE account_id = ?').get('account-1') as { count: number }).count,
      fts: (db.prepare('SELECT COUNT(*) AS count FROM contacts_fts WHERE account_id = ?').get('account-1') as { count: number }).count,
    }));
    expect(counts).toEqual({ contacts: 0, fts: 0 });
    expect(
      await runStorageRead((db) => searchContactsIndex(db, 'account-1', 'alice', 10)),
    ).toEqual([]);
  });

  it('keeps one FTS row per contact when the slot repeats an id', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('contacts:account-1', [
      { id: 'dup', email: 'old@example.test', name: 'Old', createdAt: '', updatedAt: '' },
      { id: 'dup', email: 'new@example.test', name: 'New', createdAt: '', updatedAt: '' },
    ]);

    const { runStorageRead } = await import('@/lib/database');
    const { searchContactsIndex } = await import('@/lib/contacts-index');
    const counts = await runStorageRead((db) => ({
      contacts: (db.prepare('SELECT COUNT(*) AS count FROM contacts WHERE account_id = ?').get('account-1') as { count: number }).count,
      fts: (db.prepare('SELECT COUNT(*) AS count FROM contacts_fts WHERE account_id = ?').get('account-1') as { count: number }).count,
    }));
    expect(counts).toEqual({ contacts: 1, fts: 1 });

    const results = await runStorageRead((db) => searchContactsIndex(db, 'account-1', 'new', 10));
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ id: 'dup', email: 'new@example.test' });
    expect(
      await runStorageRead((db) => searchContactsIndex(db, 'account-1', 'old', 10)),
    ).toEqual([]);
  });

  it('rebuilds the FTS index when corrupt entries keep the row count equal', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('contacts:account-1', [
      { id: '1', email: 'alice@example.test', name: 'Alice', createdAt: '', updatedAt: '' },
      { id: '2', email: 'bob@example.test', name: 'Bob', createdAt: '', updatedAt: '' },
    ]);
    const { getStorageDatabase, createStorageSchema } = await import('@/lib/database');
    const db = await getStorageDatabase();
    db.prepare('DELETE FROM contacts_fts').run();
    db.prepare('INSERT INTO contacts_fts (account_id, id, email, name) VALUES (?, ?, ?, ?)').run(
      'account-1',
      '1',
      'alice@example.test',
      'alice',
    );
    db.prepare('INSERT INTO contacts_fts (account_id, id, email, name) VALUES (?, ?, ?, ?)').run(
      'account-1',
      '1',
      'alice@example.test',
      'alice',
    );

    createStorageSchema(db);

    const found = db
      .prepare('SELECT id FROM contacts_fts WHERE contacts_fts MATCH ? ORDER BY id')
      .all('"bob"') as Array<{ id: string }>;
    expect(found.map((row) => row.id)).toEqual(['2']);
    const count = (
      db.prepare('SELECT COUNT(*) AS count FROM contacts_fts').get() as { count: number }
    ).count;
    expect(count).toBe(2);
  });

  it('rebuilds the FTS index when schema creation finds it out of sync', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('contacts:account-1', [
      { id: '1', email: 'alice@example.test', name: 'Alice', createdAt: '', updatedAt: '' },
    ]);
    const { getStorageDatabase, createStorageSchema } = await import('@/lib/database');
    const db = await getStorageDatabase();
    db.prepare('DELETE FROM contacts_fts').run();

    createStorageSchema(db);

    const found = db.prepare('SELECT id FROM contacts_fts WHERE contacts_fts MATCH ?').all('"alice"') as Array<{ id: string }>;
    expect(found.map((row) => row.id)).toEqual(['1']);
  });

  it('verifies a healthy large contacts_fts index in linear time', async () => {
    const { getStorageDatabase, createStorageSchema } = await import('@/lib/database');
    const db = await getStorageDatabase();
    const insert = db.prepare(
      'INSERT INTO contacts (account_id, id, email_lower, name_lower, data, position) VALUES (?, ?, ?, ?, ?, ?)',
    );
    db.transaction(() => {
      for (let index = 0; index < 6_000; index += 1) {
        insert.run(
          'account-1',
          `contact-${index}`,
          `user-${index}@example.test`,
          `user ${index}`,
          JSON.stringify({ id: `contact-${index}` }),
          index,
        );
      }
    })();
    createStorageSchema(db, { rebuildContactsFts: true });

    const started = performance.now();
    createStorageSchema(db);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(1_000);
  });

  it('searches long queries through the FTS5 index instead of scanning contacts', async () => {
    const { writeStorage } = await import('@/lib/storage');
    await writeStorage('contacts:account-1', [
      { id: '1', email: 'alice@example.test', name: 'Alice', createdAt: '', updatedAt: '' },
    ]);
    const { runStorageRead } = await import('@/lib/database');

    const plan = await runStorageRead((db) =>
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT c.data
           FROM contacts_fts
           JOIN contacts c ON c.account_id = contacts_fts.account_id AND c.id = contacts_fts.id
           WHERE contacts_fts MATCH ? AND contacts_fts.account_id = ?
             AND (c.email_lower LIKE ? ESCAPE '\\' OR c.name_lower LIKE ? ESCAPE '\\')
           ORDER BY c.email_lower ASC LIMIT ?`,
        )
        .all('"alice"', 'account-1', '%alice%', '%alice%', 10) as Array<{ detail: string }>,
    );

    const details = plan.map((row) => row.detail).join('\n');
    expect(details).toMatch(/SCAN contacts_fts VIRTUAL TABLE INDEX/);
    expect(details).not.toMatch(/SCAN contacts\b/);
    expect(details).toMatch(/SEARCH c USING INDEX/);
  });
});
