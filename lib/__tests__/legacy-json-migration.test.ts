import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

describe('legacy JSON migration', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-migration-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('imports sessions, settings, contacts, rules and slots then moves originals to legacy-json-backup', async () => {
    const { encryptData } = await import('@/lib/storage');
    const contact = {
      id: 'contact-1',
      email: 'friend@example.test',
      name: 'Friend',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      groups: [],
    };
    const session = {
      sessionId: 'sess-1',
      accountId: 'account-1',
      email: 'owner@example.test',
      expiresAt: Date.now() + 60_000,
      cookieValue: 'cookie-1',
    };

    await fs.writeFile(path.join(dataDir, 'sessions.json'), JSON.stringify({ 'sess-1': session }));
    await fs.writeFile(
      path.join(dataDir, '.settings.json'),
      JSON.stringify({ 'account-1': { theme: 'dark', signature: 'old' } }),
    );
    await fs.writeFile(path.join(dataDir, 'contacts_account-1.json'), JSON.stringify([contact]));
    await fs.writeFile(
      path.join(dataDir, 'filter-rules.json'),
      JSON.stringify({ 'account-1': [{ id: 'rule-1', name: 'Rule', enabled: true }] }),
    );
    await fs.writeFile(path.join(dataDir, 'hotkeys_account-1.json'), JSON.stringify([{ id: 'h1' }]));
    await fs.writeFile(
      path.join(dataDir, 'oauth_tokens.enc'),
      encryptData(JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'secret-token' } })),
    );
    await fs.writeFile(path.join(dataDir, 'oauth-states.json'), encryptData(JSON.stringify({ state: { state: 'state' } })));
    await fs.writeFile(path.join(dataDir, 'legacy-file.lock'), 'stale');

    const { getStorageDatabase } = await import('@/lib/database');
    const { loadSessions } = await import('@/lib/storage');
    const { getAccountSettings } = await import('@/lib/settings-store');
    const { searchContactsIndex } = await import('@/lib/contacts-index');
    const { readStorage, readEncryptedStorage } = await import('@/lib/storage');
    const { loadRules } = await import('@/lib/filter-rules-store');

    const db = await getStorageDatabase();
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');

    await expect(loadSessions()).resolves.toHaveProperty('size', 1);
    await expect(getAccountSettings('account-1')).resolves.toMatchObject({
      theme: 'dark',
      signature: 'old',
    });
    await expect(readStorage('hotkeys:account-1', [])).resolves.toEqual([{ id: 'h1' }]);
    await expect(loadRules('account-1')).resolves.toEqual([
      { id: 'rule-1', name: 'Rule', enabled: true },
    ]);
    await expect(readEncryptedStorage('oauth-tokens', {})).resolves.toMatchObject({
      'account-1': { accessToken: 'secret-token' },
    });
    await expect(readEncryptedStorage('oauth-states', {})).resolves.toMatchObject({
      state: { state: 'state' },
    });
    expect(
      searchContactsIndex(db, 'account-1', 'fri', 10).map((entry) => entry.email),
    ).toEqual(['friend@example.test']);

    const legacyDir = path.join(dataDir, 'legacy-json-backup');
    const backups = (await fs.readdir(legacyDir)).sort();
    expect(backups).toEqual([
      '.settings.json',
      'contacts_account-1.json',
      'filter-rules.json',
      'hotkeys_account-1.json',
      'legacy-file.lock',
      'oauth-states.json',
      'oauth_tokens.enc',
      'sessions.json',
    ]);
    for (const name of backups) {
      await expect(fs.access(path.join(dataDir, name))).rejects.toThrow();
    }
  });

  it('is idempotent and does not import the same files again after restarting', async () => {
    await fs.writeFile(
      path.join(dataDir, 'labels_account-1.json'),
      JSON.stringify([{ id: 'label-1', name: 'Work' }]),
    );

    const first = await import('@/lib/storage');
    await expect(first.readStorage('labels:account-1', [])).resolves.toEqual([
      { id: 'label-1', name: 'Work' },
    ]);
    const backups = await fs.readdir(path.join(dataDir, 'legacy-json-backup'));
    expect(backups).toEqual(['labels_account-1.json']);

    // A different worker starts against the same directory; the marker makes
    // the migration a no-op and the backup copy is not imported again.
    vi.resetModules();
    const second = await import('@/lib/storage');
    await expect(second.readStorage('labels:account-1', [])).resolves.toEqual([
      { id: 'label-1', name: 'Work' },
    ]);
    expect(await fs.readdir(path.join(dataDir, 'legacy-json-backup'))).toEqual([
      'labels_account-1.json',
    ]);
  });

  it('preserves a corrupt legacy file instead of importing or deleting it', async () => {
    const corrupt = '[{"id":"keep"';
    await fs.writeFile(path.join(dataDir, 'filter-jobs.json'), corrupt);
    await fs.writeFile(path.join(dataDir, 'labels_account-1.json'), JSON.stringify([{ id: 'label-1' }]));

    const { readStorage } = await import('@/lib/storage');
    await expect(readStorage('labels:account-1', [])).resolves.toEqual([{ id: 'label-1' }]);

    await expect(fs.readFile(path.join(dataDir, 'filter-jobs.json'), 'utf-8')).resolves.toBe(corrupt);
    const legacyDir = path.join(dataDir, 'legacy-json-backup');
    expect(await fs.readdir(legacyDir)).toEqual(['labels_account-1.json']);
  });

  it('skips a legacy slot with the wrong shape and leaves it in place', async () => {
    await fs.writeFile(path.join(dataDir, 'filter-jobs.json'), '{}');

    const { readStorage } = await import('@/lib/storage');
    await expect(readStorage('filter-jobs', [])).resolves.toEqual([]);
    await expect(fs.readFile(path.join(dataDir, 'filter-jobs.json'), 'utf-8')).resolves.toBe('{}');
  });

  it('rolls back the import when verification fails before moving files', async () => {
    const { getStorageDatabase } = await import('@/lib/database');
    const db = await getStorageDatabase();
    db.exec(`
      CREATE TRIGGER corrupt_slot AFTER INSERT ON storage_slots
      BEGIN
        UPDATE storage_slots SET value = '[]' WHERE key = NEW.key;
      END;
    `);
    const labelsFile = path.join(dataDir, 'labels_account-1.json');
    const original = JSON.stringify([{ id: 'label-1' }]);
    await fs.writeFile(labelsFile, original);

    const { migrateLegacyJsonData } = await import('@/lib/legacy-json-migration');
    await expect(migrateLegacyJsonData(db, dataDir)).rejects.toThrow(
      /verification failed/,
    );

    const row = db
      .prepare('SELECT value FROM storage_slots WHERE key = ?')
      .get('labels:account-1');
    expect(row).toBeUndefined();
    await expect(fs.readFile(labelsFile, 'utf-8')).resolves.toBe(original);
    await expect(fs.access(path.join(dataDir, 'legacy-json-backup'))).rejects.toThrow();
  });

  it('finishes moving files after a move failure without re-importing over newer data', async () => {
    const labelsFile = path.join(dataDir, 'labels_account-1.json');
    await fs.writeFile(labelsFile, JSON.stringify([{ id: 'label-original' }]));
    const realLink = fs.link.bind(fs);
    const linkSpy = vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (String(from) === labelsFile) {
        throw Object.assign(new Error('link denied'), { code: 'EACCES' });
      }
      return realLink(from, to);
    });

    const first = await import('@/lib/storage');
    await expect(first.readStorage('labels:account-1', [])).resolves.toEqual([
      { id: 'label-original' },
    ]);
    expect(linkSpy).toHaveBeenCalled();
    await expect(fs.access(labelsFile)).resolves.toBeUndefined();

    linkSpy.mockRestore();
    await first.writeStorage('labels:account-1', [{ id: 'label-new' }]);

    vi.resetModules();
    const second = await import('@/lib/storage');
    await expect(second.readStorage('labels:account-1', [])).resolves.toEqual([
      { id: 'label-new' },
    ]);
    await expect(fs.access(labelsFile)).rejects.toThrow();
    expect(await fs.readdir(path.join(dataDir, 'legacy-json-backup'))).toEqual([
      'labels_account-1.json',
    ]);
  });

  it('rechecks import records inside the write transaction before upserting', async () => {
    const { getStorageDatabase, runStorageWrite } = await import('@/lib/database');
    const db = await getStorageDatabase();
    const labelsFile = path.join(dataDir, 'labels_account-1.json');
    await fs.writeFile(labelsFile, JSON.stringify([{ id: 'label-legacy' }]));

    const realReadFile = fs.readFile.bind(fs);
    let releaseRead!: () => void;
    let markReadStarted!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(((filePath: unknown, ...args: unknown[]) => {
      if (String(filePath) === labelsFile) {
        markReadStarted();
        return readGate.then(() => (realReadFile as (...a: unknown[]) => Promise<unknown>)(filePath, ...args));
      }
      return (realReadFile as (...a: unknown[]) => Promise<unknown>)(filePath, ...args);
    }) as typeof fs.readFile);

    const { migrateLegacyJsonData } = await import('@/lib/legacy-json-migration');
    const migrating = migrateLegacyJsonData(db, dataDir);
    await readStarted;

    // Another process commits its import record and newer data while this
    // process is still reading the legacy file, before it starts its own
    // write transaction.
    await runStorageWrite((tx) => {
      tx.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(
        `legacy-json-imported:${path.resolve(labelsFile)}`,
        new Date().toISOString(),
      );
      tx.prepare(
        'INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)',
      ).run('labels:account-1', JSON.stringify([{ id: 'label-newer' }]), Date.now());
    });

    releaseRead();
    try {
      await migrating;
    } finally {
      readSpy.mockRestore();
    }

    const row = db
      .prepare('SELECT value FROM storage_slots WHERE key = ?')
      .get('labels:account-1') as { value: string } | undefined;
    expect(JSON.parse(row?.value ?? 'null')).toEqual([{ id: 'label-newer' }]);
  });

  it('fails without moving OAuth files or marking completion when SESSION_SECRET is missing', async () => {
    const { encryptData } = await import('@/lib/storage');
    const encryptedTokens = encryptData(
      JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'secret-token' } }),
    );
    const tokensFile = path.join(dataDir, 'oauth_tokens.enc');
    const labelsFile = path.join(dataDir, 'labels_account-1.json');
    await fs.writeFile(tokensFile, encryptedTokens);
    await fs.writeFile(labelsFile, JSON.stringify([{ id: 'label-1' }]));
    delete process.env.SESSION_SECRET;

    const { getStorageDatabase } = await import('@/lib/database');
    await expect(getStorageDatabase()).rejects.toThrow(/SESSION_SECRET/);

    await expect(fs.readFile(tokensFile, 'utf-8')).resolves.toBe(encryptedTokens);
    await expect(fs.readFile(labelsFile, 'utf-8')).resolves.toContain('label-1');
    await expect(fs.access(path.join(dataDir, 'legacy-json-backup'))).rejects.toThrow();
    const db = new Database(path.join(dataDir, 'homemail.db'), { readonly: true });
    try {
      expect(
        db.prepare('SELECT 1 FROM meta WHERE key = ?').get('legacy-json-migrated'),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('fails without moving OAuth files or marking completion when an OAuth file cannot be decrypted', async () => {
    const statesFile = path.join(dataDir, 'oauth_states.enc');
    const labelsFile = path.join(dataDir, 'labels_account-1.json');
    await fs.writeFile(statesFile, 'not-a-valid-encrypted-payload');
    await fs.writeFile(labelsFile, JSON.stringify([{ id: 'label-1' }]));

    const { getStorageDatabase } = await import('@/lib/database');
    await expect(getStorageDatabase()).rejects.toThrow(/oauth_states\.enc/);

    await expect(fs.readFile(statesFile, 'utf-8')).resolves.toBe('not-a-valid-encrypted-payload');
    await expect(fs.readFile(labelsFile, 'utf-8')).resolves.toContain('label-1');
    await expect(fs.access(path.join(dataDir, 'legacy-json-backup'))).rejects.toThrow();
    const db = new Database(path.join(dataDir, 'homemail.db'), { readonly: true });
    try {
      expect(
        db.prepare('SELECT 1 FROM meta WHERE key = ?').get('legacy-json-migrated'),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('keeps earlier legacy backup files when a name collides', async () => {
    const backupDir = path.join(dataDir, 'legacy-json-backup');
    await fs.mkdir(backupDir, { recursive: true });
    const existingBackup = path.join(backupDir, 'labels_account-1.json');
    await fs.writeFile(existingBackup, 'earlier-backup');
    await fs.writeFile(
      path.join(dataDir, 'labels_account-1.json'),
      JSON.stringify([{ id: 'new-label' }]),
    );

    const { readStorage } = await import('@/lib/storage');
    await expect(readStorage('labels:account-1', [])).resolves.toEqual([{ id: 'new-label' }]);

    await expect(fs.readFile(existingBackup, 'utf-8')).resolves.toBe('earlier-backup');
    await expect(
      fs.readFile(path.join(backupDir, 'labels_account-1-1.json'), 'utf-8'),
    ).resolves.toContain('new-label');
  });

  it('fails migration without marking completion when reading an OAuth file fails', async () => {
    const { encryptData } = await import('@/lib/storage');
    const tokensFile = path.join(dataDir, 'oauth_tokens.enc');
    const labelsFile = path.join(dataDir, 'labels_account-1.json');
    const encryptedTokens = encryptData(
      JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'token' } }),
    );
    await fs.writeFile(tokensFile, encryptedTokens);
    await fs.writeFile(labelsFile, JSON.stringify([{ id: 'label-1' }]));
    const realReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(((filePath: unknown, ...args: unknown[]) => {
      if (String(filePath) === tokensFile) {
        return Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
      }
      return (realReadFile as (...a: unknown[]) => Promise<unknown>)(filePath, ...args);
    }) as typeof fs.readFile);

    try {
      const { getStorageDatabase } = await import('@/lib/database');
      await expect(getStorageDatabase()).rejects.toThrow(/oauth_tokens\.enc/);
    } finally {
      readSpy.mockRestore();
    }

    await expect(fs.readFile(tokensFile, 'utf-8')).resolves.toBe(encryptedTokens);
    await expect(fs.readFile(labelsFile, 'utf-8')).resolves.toContain('label-1');
    await expect(fs.access(path.join(dataDir, 'legacy-json-backup'))).rejects.toThrow();
    const db = new Database(path.join(dataDir, 'homemail.db'), { readonly: true });
    try {
      expect(
        db.prepare('SELECT 1 FROM meta WHERE key = ?').get('legacy-json-migrated'),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('reserves encrypted OAuth slot keys from generic JSON files sorted earlier', async () => {
    const { encryptData } = await import('@/lib/storage');
    const plaintextFile = path.join(dataDir, 'oauth-tokens.json');
    const encryptedFile = path.join(dataDir, 'oauth_tokens.enc');
    const encryptedTokens = encryptData(
      JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'secret-token' } }),
    );
    await fs.writeFile(plaintextFile, JSON.stringify({ 'account-1': { accessToken: 'plaintext' } }));
    await fs.writeFile(encryptedFile, encryptedTokens);

    const { readEncryptedStorage } = await import('@/lib/storage');
    await expect(readEncryptedStorage('oauth-tokens', {})).resolves.toEqual({
      'account-1': { accountId: 'account-1', accessToken: 'secret-token' },
    });
    const db = new Database(path.join(dataDir, 'homemail.db'), { readonly: true });
    try {
      const row = db
        .prepare('SELECT value, encrypted FROM storage_slots WHERE key = ?')
        .get('oauth-tokens') as { value: string; encrypted: number } | undefined;
      expect(row).toEqual({ value: encryptedTokens, encrypted: 1 });
    } finally {
      db.close();
    }
    await expect(fs.readFile(plaintextFile, 'utf-8')).resolves.toContain('plaintext');
  });

  it('imports legacy files left at the pre-DATA_DIR working location', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-migration-cwd-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      await fs.mkdir(path.join(root, 'data'), { recursive: true });
      await fs.writeFile(
        path.join(root, 'data', 'filter-rules.json'),
        JSON.stringify({ 'legacy-account': [{ id: 'rule-legacy' }] }),
      );
      await fs.writeFile(
        path.join(root, '.settings.json'),
        JSON.stringify({ 'legacy-account': { theme: 'dark' } }),
      );

      const { loadRules } = await import('@/lib/filter-rules-store');
      const { getAccountSettings } = await import('@/lib/settings-store');
      await expect(loadRules('legacy-account')).resolves.toEqual([{ id: 'rule-legacy' }]);
      await expect(getAccountSettings('legacy-account')).resolves.toMatchObject({ theme: 'dark' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the DATA_DIR copy when a legacy working-directory copy also exists', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-migration-cwd-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      await fs.mkdir(path.join(root, 'data'), { recursive: true });
      await fs.writeFile(
        path.join(dataDir, 'filter-rules.json'),
        JSON.stringify({ 'account-1': [{ id: 'from-data-dir' }] }),
      );
      await fs.writeFile(
        path.join(root, 'data', 'filter-rules.json'),
        JSON.stringify({ 'account-1': [{ id: 'from-cwd' }] }),
      );

      const { loadRules } = await import('@/lib/filter-rules-store');
      await expect(loadRules('account-1')).resolves.toEqual([{ id: 'from-data-dir' }]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('preserves existing accounts and sessions while importing missing records', async () => {
    const { getStorageDatabase, runStorageWrite } = await import('@/lib/database');
    const db = await getStorageDatabase();
    await runStorageWrite((tx) => {
      tx.prepare(
        'INSERT INTO account_settings (account_id, value, updated_at) VALUES (?, ?, ?)',
      ).run('account-a', JSON.stringify({ theme: 'fresh' }), Date.now());
      tx.prepare(
        'INSERT INTO sessions (session_id, account_id, email, expires_at, cookie_value) VALUES (?, ?, ?, ?, ?)',
      ).run('session-a', 'account-a', 'a@example.test', Date.now() + 60_000, 'cookie-a-fresh');
    });
    await fs.writeFile(
      path.join(dataDir, '.settings.json'),
      JSON.stringify({
        'account-a': { theme: 'stale' },
        'account-b': { theme: 'imported' },
      }),
    );
    await fs.writeFile(
      path.join(dataDir, 'sessions.json'),
      JSON.stringify({
        'session-a': {
          sessionId: 'session-a',
          accountId: 'account-a',
          email: 'a@example.test',
          expiresAt: Date.now() + 120_000,
          cookieValue: 'cookie-a-stale',
        },
        'session-b': {
          sessionId: 'session-b',
          accountId: 'account-b',
          email: 'b@example.test',
          expiresAt: Date.now() + 120_000,
          cookieValue: 'cookie-b-imported',
        },
      }),
    );

    const { migrateLegacyJsonData } = await import('@/lib/legacy-json-migration');
    await expect(
      migrateLegacyJsonData(db, dataDir, { preserveExisting: true }),
    ).resolves.toBe(true);

    const settings = db
      .prepare('SELECT account_id, value FROM account_settings ORDER BY account_id')
      .all() as Array<{ account_id: string; value: string }>;
    expect(settings).toEqual([
      { account_id: 'account-a', value: JSON.stringify({ theme: 'fresh' }) },
      { account_id: 'account-b', value: JSON.stringify({ theme: 'imported' }) },
    ]);
    const sessions = db
      .prepare('SELECT session_id, cookie_value FROM sessions ORDER BY session_id')
      .all() as Array<{ session_id: string; cookie_value: string }>;
    expect(sessions).toEqual([
      { session_id: 'session-a', cookie_value: 'cookie-a-fresh' },
      { session_id: 'session-b', cookie_value: 'cookie-b-imported' },
    ]);
  });
});
