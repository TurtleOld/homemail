import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileAsync = promisify(execFile);

const originalEnv = process.env;
const ENCRYPTION_KEY = 'roundtrip-test-encryption-key-0123456789';
let workDir: string;

beforeEach(async () => {
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-backup-test-'));
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.env = originalEnv;
  await fs.rm(workDir, { recursive: true, force: true });
});

/**
 * Derive the storage slot encryption key the same way the runtime does.
 *
 * Args:
 *   secret: SESSION_SECRET value used for the fixture.
 *
 * Returns:
 *   A 32-byte AES key.
 */
function deriveStorageKey(secret: string): Buffer {
  const prk = crypto
    .createHmac('sha256', 'mailclient-hkdf-salt-v1')
    .update(secret)
    .digest();
  return crypto.createHmac('sha256', prk).update('storage-encryption-v1\x01').digest();
}

/**
 * Encrypt a legacy storage slot fixture in the runtime format.
 *
 * Args:
 *   data: Plain-text JSON payload.
 *   secret: SESSION_SECRET value used for the fixture.
 *
 * Returns:
 *   Base64url payload of `iv || authTag || ciphertext`.
 */
function encryptSlotValue(data: string, secret: string): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveStorageKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

/**
 * Decrypt a storage slot value written by the restore test fixture.
 *
 * Args:
 *   value: Base64url payload.
 *   secret: SESSION_SECRET value used for the fixture.
 *
 * Returns:
 *   Decrypted UTF-8 text.
 */
function decryptSlotValue(value: string, secret: string): string {
  const data = Buffer.from(value, 'base64url');
  const iv = data.subarray(0, 16);
  const tag = data.subarray(16, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveStorageKey(secret), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data.subarray(32)), decipher.final()]).toString('utf8');
}

async function writeFixture(dataDir: string, sessionSecret = ENCRYPTION_KEY): Promise<void> {
  await fs.mkdir(path.join(dataDir, 'security-logs'), { recursive: true });
  const files: Record<string, string> = {
    'sessions.json': '{"session":"marker-sessions"}',
    'user_accounts.json': 'marker-accounts',
    'filters.json': 'marker-filters',
    'filter-rules.json': 'marker-filter-rules',
    'filter-jobs.json': 'marker-filter-jobs',
    '.settings.json': 'marker-legacy-settings',
    'settings_user.json': 'marker-settings',
    'contacts_user.json': 'marker-contacts',
    'contactGroups_user.json': 'marker-groups',
    'emailTemplates_user.json': 'marker-templates',
    'labels_user.json': JSON.stringify([{ id: 'marker-label-id', name: 'marker-labels' }]),
    'messageLabels_user.json': 'marker-message-labels',
    'oauth_tokens.enc': encryptSlotValue(
      JSON.stringify({
        'account-marker': {
          accountId: 'account-marker',
          accessToken: 'marker-oauth-tokens',
          tokenType: 'Bearer',
          issuedAt: Date.now(),
        },
      }),
      sessionSecret,
    ),
    'oauth_states.enc': encryptSlotValue(
      JSON.stringify({ 'state-marker': { state: 'state-marker', marker: 'marker-oauth-states' } }),
      sessionSecret,
    ),
    // Left over from an install that still had the removed password login.
    'credentials.enc': 'marker-obsolete-passwords',
    'allScheduledMessages.json': 'marker-send-queue',
    'security-logs/app.log': 'marker-security-log',
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(dataDir, name), content);
  }
}

const BACKUP_MAGIC = Buffer.from('HOMEMAIL-BACKUP-V2\n', 'utf8');

/** Decrypts a backup with the same key format the restore script uses. */
async function decryptBackupFile(filePath: string, key: string): Promise<Buffer> {
  const encrypted = await fs.readFile(filePath);
  let derived: Buffer;
  let offset: number;
  if (encrypted.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    const salt = encrypted.subarray(BACKUP_MAGIC.length, BACKUP_MAGIC.length + 16);
    offset = BACKUP_MAGIC.length + 16;
    derived = crypto.scryptSync(key, salt, 32);
  } else {
    offset = 0;
    derived = crypto.scryptSync(key, 'backup-salt', 32);
  }
  const iv = encrypted.subarray(offset, offset + 16);
  const tag = encrypted.subarray(offset + 16, offset + 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', derived, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted.subarray(offset + 32)), decipher.final()]);
}

/** Encrypts an archive in the backup format, for archives this code did not write. */
async function encryptBackupFile(data: Buffer, key: string): Promise<Buffer> {
  const derived = crypto.scryptSync(key, 'backup-salt', 32);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', derived, iv);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

describe('CLI backup', () => {
  it('includes every persistent file and skips backups and transient files', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await writeFixture(dataDir);
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(path.join(backupDir, 'backup-old.tar.gz'), 'old backup');
    await fs.writeFile(path.join(dataDir, '.health-check'), '');
    await fs.writeFile(path.join(dataDir, 'oauth_states.lock'), '');
    await fs.writeFile(path.join(dataDir, 'allScheduledMessages.json.tmp.123.456'), 'partial');
    await fs.writeFile(path.join(dataDir, 'restore-temp.tar.gz'), 'legacy leftover');
    await fs.writeFile(path.join(dataDir, 'homemail.db-wal'), 'wal sidecar');
    await fs.writeFile(path.join(dataDir, 'homemail.db-shm'), 'shm sidecar');
    await fs.writeFile(path.join(dataDir, 'homemail.db-journal'), 'journal sidecar');

    const { listBackupEntries } = await import('../backup');
    const entries = await listBackupEntries(dataDir, backupDir);

    expect(entries).toEqual([
      '.settings.json',
      'allScheduledMessages.json',
      'contactGroups_user.json',
      'contacts_user.json',
      'emailTemplates_user.json',
      'filter-jobs.json',
      'filter-rules.json',
      'filters.json',
      'labels_user.json',
      'messageLabels_user.json',
      'oauth_states.enc',
      'oauth_tokens.enc',
      'security-logs',
      'sessions.json',
      'settings_user.json',
      'user_accounts.json',
    ]);

    // The obsolete password store of an upgraded install must not be copied
    // into new archives, even though the file is still on disk.
    expect(entries).not.toContain('credentials.enc');

    const deepBackupDir = path.join(dataDir, 'backups', 'nested');
    await fs.mkdir(deepBackupDir, { recursive: true });
    await fs.writeFile(path.join(deepBackupDir, 'backup-deep.tar.gz'), 'nested backup');
    await expect(listBackupEntries(dataDir, deepBackupDir)).resolves.not.toContain('backups');

    await fs.rm(dataDir, { recursive: true, force: true });
    await expect(listBackupEntries(dataDir, backupDir)).resolves.toEqual([]);
  });

  it('round-trips an encrypted backup into an empty directory', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await writeFixture(dataDir);
    await fs.writeFile(path.join(dataDir, '.health-check'), '');
    await fs.writeFile(path.join(dataDir, 'oauth_states.lock'), '');
    await fs.writeFile(path.join(dataDir, 'allScheduledMessages.json.tmp.123.456'), 'partial');

    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');
    const backupPath = await createBackup();

    expect(backupPath).not.toBe('');
    const encrypted = await fs.readFile(backupPath);
    expect(encrypted.toString('utf-8')).not.toContain('marker-sessions');

    const restoreDir = path.join(workDir, 'restored');
    process.env.DATA_DIR = restoreDir;
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup(path.basename(backupPath));

    await expect(fs.access(path.join(restoreDir, 'homemail.db'))).resolves.toBeUndefined();
    const restored = [
      'sessions.json',
      'user_accounts.json',
      'filters.json',
      'filter-rules.json',
      'filter-jobs.json',
      '.settings.json',
      'settings_user.json',
      'contacts_user.json',
      'contactGroups_user.json',
      'emailTemplates_user.json',
      'labels_user.json',
      'messageLabels_user.json',
      'oauth_tokens.enc',
      'oauth_states.enc',
      'allScheduledMessages.json',
    ];
    for (const name of restored) {
      if (name.endsWith('.enc')) {
        await expect(fs.access(path.join(restoreDir, 'legacy-json-backup', name))).resolves.toBeUndefined();
        continue;
      }
      await expect(
        fs.readFile(path.join(restoreDir, 'legacy-json-backup', name), 'utf-8'),
      ).resolves.toContain('marker-');
    }
    const restoredDb = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const tokenRow = restoredDb
        .prepare('SELECT value, encrypted FROM storage_slots WHERE key = ?')
        .get('oauth-tokens') as { value: string; encrypted: number } | undefined;
      expect(tokenRow?.encrypted).toBe(1);
      expect(decryptSlotValue(tokenRow!.value, ENCRYPTION_KEY)).toContain('marker-oauth-tokens');
      const stateRow = restoredDb
        .prepare('SELECT value, encrypted FROM storage_slots WHERE key = ?')
        .get('oauth-states') as { value: string; encrypted: number } | undefined;
      expect(stateRow?.encrypted).toBe(1);
      expect(decryptSlotValue(stateRow!.value, ENCRYPTION_KEY)).toContain('marker-oauth-states');
    } finally {
      restoredDb.close();
    }
    await expect(
      fs.readFile(path.join(restoreDir, 'security-logs/app.log'), 'utf-8'),
    ).resolves.toContain('marker-');

    await expect(fs.access(path.join(restoreDir, 'credentials.enc'))).rejects.toThrow();

    for (const transient of ['.health-check', 'oauth_states.lock', 'allScheduledMessages.json.tmp.123.456']) {
      await expect(fs.access(path.join(restoreDir, transient))).rejects.toThrow();
    }
    await expect(fs.access(path.join(restoreDir, 'backups'))).rejects.toThrow();

    const archive = await decryptBackupFile(backupPath, ENCRYPTION_KEY);
    expect(archive.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
  });

  it('snapshots a live WAL database and restores it into an empty directory', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await fs.mkdir(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'homemail.db');
    const live = new Database(dbPath);
    live.pragma('journal_mode = WAL');
    live.pragma('wal_autocheckpoint = 0');
    live.exec(`
      CREATE TABLE storage_slots (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        encrypted INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
    live
      .prepare('INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)')
      .run('contacts:account-1', JSON.stringify([{ id: 'contact-1' }]), Date.now());
    // Keep the writer connection open with frames still in the WAL: a plain
    // file copy would miss or tear them.
    await fs.writeFile(path.join(dataDir, 'homemail.db-wal.tmp'), 'keep');

    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');
    const backupPath = await createBackup();

    expect(backupPath).not.toBe('');
    const archive = await decryptBackupFile(backupPath, ENCRYPTION_KEY);
    expect(archive.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
    const archivePath = path.join(workDir, 'snapshot.tar.gz');
    await fs.writeFile(archivePath, archive);
    const { stdout: archiveListing } = await execFileAsync('tar', ['-tzf', archivePath]);
    expect(archiveListing).toContain('homemail.db');
    expect(archiveListing).not.toContain('homemail.db-wal');
    expect(archiveListing).not.toContain('homemail.db-shm');

    const restoreDir = path.join(workDir, 'restored');
    process.env.DATA_DIR = restoreDir;
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup(path.basename(backupPath));

    const restored = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const row = restored
        .prepare('SELECT value FROM storage_slots WHERE key = ?')
        .get('contacts:account-1') as { value: string } | undefined;
      expect(row?.value).toBe(JSON.stringify([{ id: 'contact-1' }]));
    } finally {
      restored.close();
    }
    const liveRow = live
      .prepare('SELECT value FROM storage_slots WHERE key = ?')
      .get('contacts:account-1') as { value: string } | undefined;
    expect(liveRow?.value).toBe(JSON.stringify([{ id: 'contact-1' }]));
    live.close();
  });

  it('uses a different key salt for every archive', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await writeFixture(dataDir);
    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');

    const first = await fs.readFile(await createBackup());
    const second = await fs.readFile(await createBackup());

    expect(first.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)).toBe(true);
    expect(second.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)).toBe(true);
    const saltOf = (archive: Buffer) =>
      archive.subarray(BACKUP_MAGIC.length, BACKUP_MAGIC.length + 16);
    expect(saltOf(first).equals(saltOf(second))).toBe(false);
  });

  it('restores a snapshot into a database while another connection is open', async () => {
    const sourceDir = path.join(workDir, 'source');
    const backupDir = path.join(workDir, 'backups');
    await fs.mkdir(sourceDir, { recursive: true });
    const sourceDb = new Database(path.join(sourceDir, 'homemail.db'));
    sourceDb.exec(`
      CREATE TABLE storage_slots (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        encrypted INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
    sourceDb
      .prepare('INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)')
      .run('labels:account-1', JSON.stringify([{ id: 'restored' }]), Date.now());
    sourceDb.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: sourceDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');
    const backupPath = await createBackup();

    const destinationDir = path.join(workDir, 'destination');
    await fs.mkdir(destinationDir, { recursive: true });
    const destinationPath = path.join(destinationDir, 'homemail.db');
    const liveConnection = new Database(destinationPath);
    liveConnection.pragma('journal_mode = WAL');
    liveConnection.exec(`
      CREATE TABLE storage_slots (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        encrypted INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
    liveConnection
      .prepare('INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)')
      .run('labels:account-1', JSON.stringify([{ id: 'old' }]), Date.now());

    process.env = {
      ...originalEnv,
      DATA_DIR: destinationDir,
      BACKUP_DIR: path.join(destinationDir, 'backups'),
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await fs.mkdir(path.join(destinationDir, 'backups'), { recursive: true });
    await fs.copyFile(backupPath, path.join(destinationDir, 'backups', path.basename(backupPath)));
    await restoreBackup(path.basename(backupPath));

    const row = liveConnection
      .prepare('SELECT value FROM storage_slots WHERE key = ?')
      .get('labels:account-1') as { value: string } | undefined;
    expect(row?.value).toBe(JSON.stringify([{ id: 'restored' }]));
    liveConnection.close();
  });

  it('writes the archive owner-only and leaves no partial file behind', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await writeFixture(dataDir);
    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    // A permissive umask must not widen the archive beyond its owner.
    const originalUmask = process.umask(0);
    vi.resetModules();

    try {
      const { createBackup } = await import('../backup');
      const backupPath = await createBackup();

      const stats = await fs.stat(backupPath);
      expect(stats.mode & 0o777).toBe(0o600);

      const entries = await fs.readdir(backupDir);
      expect(entries).toEqual([path.basename(backupPath)]);
    } finally {
      process.umask(originalUmask);
    }
  });
});

/**
 * Write a legacy-shaped backup: encrypted, with entries packed world-readable.
 *
 * Args:
 *   backupDir: Directory the restore script reads backups from.
 *   files: Archive-relative file names and their contents.
 */
async function writeLegacyArchive(
  backupDir: string,
  files: Record<string, string | Buffer>,
): Promise<void> {
  const sourceDir = await fs.mkdtemp(path.join(workDir, 'legacy-'));
  const archiveEntries: string[] = [];

  for (const [name, content] of Object.entries(files)) {
    const filePath = path.join(sourceDir, name);
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o755 });
    await fs.writeFile(filePath, content);
    await fs.chmod(filePath, 0o644);
    archiveEntries.push(`./${name}`);
  }

  const archivePath = path.join(workDir, 'legacy.tar.gz');
  await execFileAsync('tar', ['-czf', archivePath, '-C', sourceDir, ...archiveEntries]);

  await fs.mkdir(backupDir, { recursive: true });
  await fs.writeFile(
    path.join(backupDir, 'backup-legacy.tar.gz'),
    await encryptBackupFile(await fs.readFile(archivePath), ENCRYPTION_KEY)
  );
}

/**
 * Build a SQLite database file fixture and return its raw bytes.
 *
 * Args:
 *   configure: Applies schema and rows to the fresh database before closing.
 *
 * Returns:
 *   Raw `homemail.db` file bytes.
 */
async function createSnapshotDatabaseBuffer(
  configure: (db: Database.Database) => void,
): Promise<Buffer> {
  const dir = await fs.mkdtemp(path.join(workDir, 'snapshot-'));
  const dbPath = path.join(dir, 'homemail.db');
  const db = new Database(dbPath);
  try {
    configure(db);
  } finally {
    db.close();
  }
  return fs.readFile(dbPath);
}

describe('CLI restore permissions', () => {
  it('makes entries an older archive packed world-readable owner-only', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, {
      'sessions.json': JSON.stringify({
        session: {
          sessionId: 'sess-marker',
          accountId: 'account-marker',
          email: 'marker@example.test',
          expiresAt: Date.now() + 3_600_000,
          cookieValue: 'marker-legacy',
        },
      }),
      'security-logs/app.log': 'marker-log',
    });

    const restoreDir = path.join(workDir, 'restored');
    // The archive carries this directory too, at a mode its owner chose.
    await fs.mkdir(path.join(restoreDir, 'security-logs'), { recursive: true });
    await fs.chmod(path.join(restoreDir, 'security-logs'), 0o755);
    // Not part of the archive: the permissions its owner gave it must survive.
    const unrelatedPath = path.join(restoreDir, 'labels_user.json');
    await fs.writeFile(unrelatedPath, 'marker-unrelated');
    await fs.chmod(unrelatedPath, 0o640);

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    // The staging directory lives under the OS temp directory, which is often a
    // different filesystem from the data volume; rename cannot cross one.
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(
      Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
    );
    const copyFile = vi.spyOn(fs, 'copyFile');

    await restoreBackup('backup-legacy.tar.gz');

    // One entry was moved by copy, so the fallback and its chmod were exercised.
    expect(copyFile).toHaveBeenCalledTimes(1);

    const modeOf = async (name: string): Promise<number> =>
      (await fs.stat(path.join(restoreDir, name))).mode & 0o777;

    await expect(
      fs.readFile(path.join(restoreDir, 'legacy-json-backup', 'sessions.json'), 'utf-8'),
    ).resolves.toContain('marker-legacy');
    expect(await modeOf('legacy-json-backup')).toBe(0o700);
    expect(await modeOf('legacy-json-backup/sessions.json')).toBe(0o600);
    expect(await modeOf('security-logs')).toBe(0o700);
    expect(await modeOf('security-logs/app.log')).toBe(0o600);

    await expect(fs.readFile(unrelatedPath, 'utf-8')).resolves.toBe('marker-unrelated');
    expect(await modeOf('labels_user.json')).toBe(0o640);
  });

  it('keeps the live file and no temp file when the cross-device copy fails', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, { 'restore-note.txt': 'marker-archive' });

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true });
    const livePath = path.join(restoreDir, 'sessions.json');
    await fs.writeFile(livePath, 'live-sessions');
    await fs.chmod(livePath, 0o640);

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    vi.spyOn(fs, 'rename').mockRejectedValue(
      Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
    );
    vi.spyOn(fs, 'copyFile').mockRejectedValue(
      Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    );

    await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow(/no space left/);

    await expect(fs.readFile(livePath, 'utf-8')).resolves.toBe('live-sessions');
    expect((await fs.stat(livePath)).mode & 0o777).toBe(0o640);
    expect(await fs.readdir(restoreDir)).toEqual(['sessions.json']);
  });
});

describe('CLI backup with the full SQLite schema', () => {
  it('restores tables and the FTS contact index through the snapshot path', async () => {
    const { createStorageSchema } = await import('@/lib/database');
    const sourceDir = path.join(workDir, 'source');
    const backupDir = path.join(workDir, 'backups');
    await fs.mkdir(sourceDir, { recursive: true });
    const sourceDb = new Database(path.join(sourceDir, 'homemail.db'));
    createStorageSchema(sourceDb);
    sourceDb
      .prepare('INSERT INTO contacts (account_id, id, email_lower, name_lower, data, position) VALUES (?, ?, ?, ?, ?, ?)')
      .run('account-1', 'contact-a', 'alice@example.test', 'alice', JSON.stringify({ id: 'contact-a' }), 0);
    sourceDb
      .prepare('INSERT INTO contacts_fts (account_id, id, email, name) VALUES (?, ?, ?, ?)')
      .run('account-1', 'contact-a', 'alice@example.test', 'Alice');
    sourceDb
      .prepare('INSERT INTO storage_locks (key, owner, expires_at) VALUES (?, ?, ?)')
      .run('oauth-refresh:active', 'snapshot-owner', 1);
    sourceDb.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: sourceDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');
    const backupPath = await createBackup();

    const destinationDir = path.join(workDir, 'destination');
    await fs.mkdir(destinationDir, { recursive: true });
    const destinationDb = new Database(path.join(destinationDir, 'homemail.db'));
    createStorageSchema(destinationDb);
    destinationDb
      .prepare('INSERT INTO contacts (account_id, id, email_lower, name_lower, data, position) VALUES (?, ?, ?, ?, ?, ?)')
      .run('account-1', 'contact-b', 'bob@example.test', 'bob', JSON.stringify({ id: 'contact-b' }), 0);
    destinationDb
      .prepare('INSERT INTO contacts_fts (account_id, id, email, name) VALUES (?, ?, ?, ?)')
      .run('account-1', 'contact-b', 'bob@example.test', 'Bob');
    destinationDb
      .prepare('INSERT INTO storage_locks (key, owner, expires_at) VALUES (?, ?, ?)')
      .run('oauth-refresh:active', 'live-owner', Date.now() + 60_000);

    process.env = {
      ...originalEnv,
      DATA_DIR: destinationDir,
      BACKUP_DIR: path.join(destinationDir, 'backups'),
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    const restoreBackupDir = path.join(destinationDir, 'backups');
    await fs.mkdir(restoreBackupDir, { recursive: true });
    await fs.copyFile(backupPath, path.join(restoreBackupDir, path.basename(backupPath)));
    await restoreBackup(path.basename(backupPath));

    const found = destinationDb
      .prepare("SELECT id FROM contacts_fts WHERE contacts_fts MATCH ?")
      .all('"alice"') as Array<{ id: string }>;
    expect(found.map((row) => row.id)).toEqual(['contact-a']);
    const baseContact = destinationDb
      .prepare('SELECT id FROM contacts WHERE account_id = ?')
      .all('account-1') as Array<{ id: string }>;
    expect(baseContact.map((row) => row.id)).toEqual(['contact-a']);
    const leases = destinationDb
      .prepare('SELECT key, owner FROM storage_locks')
      .all() as Array<{ key: string; owner: string }>;
    expect(leases).toEqual([{ key: 'oauth-refresh:active', owner: 'live-owner' }]);
    destinationDb.close();
  });
});

describe('CLI restore of legacy archives', () => {
  it('imports a legacy archive without homemail.db into SQLite on a migrated installation', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, {
      'labels_account-1.json': JSON.stringify([{ id: 'legacy-label', name: 'Legacy' }]),
      '.settings.json': JSON.stringify({
        'account-1': { theme: 'dark', signature: 'legacy-settings' },
      }),
      'security-logs/app.log': 'marker-security-log',
    });

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true });
    const existing = new Database(path.join(restoreDir, 'homemail.db'));
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('legacy-json-migrated', 'previous');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup('backup-legacy.tar.gz');

    const restored = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const labels = restored
        .prepare('SELECT value FROM storage_slots WHERE key = ?')
        .get('labels:account-1') as { value: string } | undefined;
      expect(JSON.parse(labels?.value ?? 'null')).toEqual([
        { id: 'legacy-label', name: 'Legacy' },
      ]);
      const settings = restored
        .prepare('SELECT value FROM account_settings WHERE account_id = ?')
        .get('account-1') as { value: string } | undefined;
      expect(JSON.parse(settings?.value ?? 'null')).toEqual({
        theme: 'dark',
        signature: 'legacy-settings',
      });
    } finally {
      restored.close();
    }

    await expect(
      fs.readFile(path.join(restoreDir, 'legacy-json-backup', 'labels_account-1.json'), 'utf-8'),
    ).resolves.toContain('legacy-label');
    await expect(
      fs.readFile(path.join(restoreDir, 'security-logs/app.log'), 'utf-8'),
    ).resolves.toBe('marker-security-log');
  });

  it('rejects an empty legacy settings archive without replacing the live database', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, {
      '.settings.json': '',
      'security-logs/app.log': 'marker-log',
    });

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true });
    const existing = new Database(path.join(restoreDir, 'homemail.db'));
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'kept');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow(/no importable data/);

    const db = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('live') as
        | { value: string }
        | undefined;
      expect(row?.value).toBe('kept');
    } finally {
      db.close();
    }
    await expect(fs.access(path.join(restoreDir, 'security-logs'))).rejects.toThrow();
  });

  it('validates the database snapshot before moving archive files into place', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, {
      'homemail.db': 'not-a-sqlite-database',
      'security-logs/app.log': 'marker-log',
    });

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true });
    const existing = new Database(path.join(restoreDir, 'homemail.db'));
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'kept');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow();

    await expect(fs.access(path.join(restoreDir, 'security-logs'))).rejects.toThrow();
    const db = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('live') as
        | { value: string }
        | undefined;
      expect(row?.value).toBe('kept');
    } finally {
      db.close();
    }
  });

  it('rejects a legacy archive with no importable data and keeps the live database', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, { 'filters.json': 'not-json' });

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true });
    const existing = new Database(path.join(restoreDir, 'homemail.db'));
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'kept');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow(/no importable data/);
    const db = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('live') as
        | { value: string }
        | undefined;
      expect(row?.value).toBe('kept');
    } finally {
      db.close();
    }
  });
});

describe('CLI legacy archive security', () => {
  it('rejects restoring legacy OAuth tokens when SESSION_SECRET is missing', async () => {
    const backupDir = path.join(workDir, 'backups');
    const encryptedTokens = encryptSlotValue(
      JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'marker-token' } }),
      'legacy-session-secret-at-least-32-chars',
    );
    await writeLegacyArchive(backupDir, {
      'oauth_tokens.enc': encryptedTokens,
      'labels_account-1.json': JSON.stringify([{ id: 'label-1', name: 'Label' }]),
    });

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true });
    const existing = new Database(path.join(restoreDir, 'homemail.db'));
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'kept');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    delete process.env.SESSION_SECRET;
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow(/SESSION_SECRET|oauth_tokens\.enc/);

    const db = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('live') as
        | { value: string }
        | undefined;
      expect(row?.value).toBe('kept');
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'storage_slots'").get()).toBeUndefined();
    } finally {
      db.close();
    }
    await expect(fs.access(path.join(restoreDir, 'oauth_tokens.enc'))).rejects.toThrow();
    await expect(fs.access(path.join(restoreDir, 'labels_account-1.json'))).rejects.toThrow();
    await expect(fs.access(path.join(restoreDir, 'legacy-json-backup'))).rejects.toThrow();
  });

  it('restores legacy OAuth tokens encrypted with SESSION_SECRET', async () => {
    const backupDir = path.join(workDir, 'backups');
    const sessionSecret = 'legacy-session-secret-at-least-32-chars';
    const encryptedTokens = encryptSlotValue(
      JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'marker-token' } }),
      sessionSecret,
    );
    await writeLegacyArchive(backupDir, {
      'oauth_tokens.enc': encryptedTokens,
      'labels_account-1.json': JSON.stringify([{ id: 'label-1', name: 'Label' }]),
    });

    const restoreDir = path.join(workDir, 'restored');
    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: sessionSecret,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup('backup-legacy.tar.gz');

    const restored = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const row = restored
        .prepare('SELECT value, encrypted FROM storage_slots WHERE key = ?')
        .get('oauth-tokens') as { value: string; encrypted: number } | undefined;
      expect(row).toEqual({ value: encryptedTokens, encrypted: 1 });
      expect(decryptSlotValue(row!.value, sessionSecret)).toContain('marker-token');
    } finally {
      restored.close();
    }
    await expect(
      fs.readFile(path.join(restoreDir, 'legacy-json-backup', 'oauth_tokens.enc'), 'utf-8'),
    ).resolves.toBe(encryptedTokens);
  });

  it('keeps earlier legacy backup files when restoring a colliding archive file', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, {
      'labels_account-1.json': JSON.stringify([{ id: 'restored-label', name: 'Restored' }]),
    });

    const restoreDir = path.join(workDir, 'restored');
    const backupCopyDir = path.join(restoreDir, 'legacy-json-backup');
    await fs.mkdir(backupCopyDir, { recursive: true });
    const existingBackup = path.join(backupCopyDir, 'labels_account-1.json');
    await fs.writeFile(existingBackup, 'existing-backup');

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup('backup-legacy.tar.gz');

    await expect(fs.readFile(existingBackup, 'utf-8')).resolves.toBe('existing-backup');
    await expect(
      fs.readFile(path.join(backupCopyDir, 'labels_account-1-1.json'), 'utf-8'),
    ).resolves.toContain('restored-label');
  });

  it('rejects an archive that contains a symbolic link without touching its target', async () => {
    const backupDir = path.join(workDir, 'backups');
    const sourceDir = await fs.mkdtemp(path.join(workDir, 'symlink-source-'));
    const targetPath = path.join(workDir, 'symlink-target.txt');
    await fs.writeFile(targetPath, 'outside-target');
    await fs.chmod(targetPath, 0o640);
    await fs.writeFile(path.join(sourceDir, 'restore-note.txt'), 'marker-archive');
    await fs.symlink(targetPath, path.join(sourceDir, 'escape.link'));

    const archivePath = path.join(workDir, 'symlink.tar.gz');
    await execFileAsync('tar', [
      '-czf',
      archivePath,
      '-C',
      sourceDir,
      './restore-note.txt',
      './escape.link',
    ]);
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(
      path.join(backupDir, 'backup-legacy.tar.gz'),
      await encryptBackupFile(await fs.readFile(archivePath), ENCRYPTION_KEY),
    );

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true });
    const existing = new Database(path.join(restoreDir, 'homemail.db'));
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'kept');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow(/symlink|symbolic link/i);

    expect((await fs.stat(targetPath)).mode & 0o777).toBe(0o640);
    await expect(fs.readFile(targetPath, 'utf-8')).resolves.toBe('outside-target');
    await expect(fs.access(path.join(restoreDir, 'restore-note.txt'))).rejects.toThrow();
    await expect(fs.access(path.join(restoreDir, 'escape.link'))).rejects.toThrow();
    const db = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('live') as
        | { value: string }
        | undefined;
      expect(row?.value).toBe('kept');
    } finally {
      db.close();
    }
  });
});

describe('CLI restore schema and permissions', () => {
  it('adds current schema tables and rebuilds contacts_fts after restoring an old snapshot', async () => {
    const sourceDir = path.join(workDir, 'source');
    const backupDir = path.join(workDir, 'backups');
    await fs.mkdir(sourceDir, { recursive: true });
    const sourceDb = new Database(path.join(sourceDir, 'homemail.db'));
    sourceDb.exec(`
      CREATE TABLE storage_slots (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        encrypted INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE contacts (
        account_id TEXT NOT NULL,
        id TEXT NOT NULL,
        email_lower TEXT NOT NULL,
        name_lower TEXT,
        data TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account_id, id)
      );
    `);
    sourceDb
      .prepare('INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)')
      .run('labels:account-1', JSON.stringify([{ id: 'old-label' }]), Date.now());
    sourceDb
      .prepare('INSERT INTO contacts (account_id, id, email_lower, name_lower, data, position) VALUES (?, ?, ?, ?, ?, ?)')
      .run('account-1', 'contact-old', 'alice@example.test', 'alice', JSON.stringify({ id: 'contact-old' }), 0);
    sourceDb.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: sourceDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');
    const backupPath = await createBackup();

    const restoreDir = path.join(workDir, 'restored');
    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: path.join(restoreDir, 'backups'),
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    const restoreBackupDir = path.join(restoreDir, 'backups');
    await fs.mkdir(restoreBackupDir, { recursive: true });
    await fs.copyFile(backupPath, path.join(restoreBackupDir, path.basename(backupPath)));
    await restoreBackup(path.basename(backupPath));

    const restoredDb = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const tables = new Set(
        (
          restoredDb
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            .all() as Array<{ name: string }>
        ).map((row) => row.name),
      );
      for (const table of ['sessions', 'account_settings', 'storage_locks', 'contacts_fts']) {
        expect(tables.has(table)).toBe(true);
      }
      const found = restoredDb
        .prepare("SELECT id FROM contacts_fts WHERE contacts_fts MATCH ?")
        .all('"alice"') as Array<{ id: string }>;
      expect(found.map((row) => row.id)).toEqual(['contact-old']);
      const label = restoredDb
        .prepare('SELECT value FROM storage_slots WHERE key = ?')
        .get('labels:account-1') as { value: string } | undefined;
      expect(JSON.parse(label?.value ?? 'null')).toEqual([{ id: 'old-label' }]);
    } finally {
      restoredDb.close();
    }
  });

  it('tightens database sidecar permissions during backup and restore', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await fs.mkdir(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'homemail.db');
    const live = new Database(dbPath);
    live.pragma('journal_mode = WAL');
    live.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    live.prepare('INSERT INTO meta VALUES (?, ?)').run('live', 'kept');
    await fs.chmod(`${dbPath}-wal`, 0o644);
    await fs.chmod(`${dbPath}-shm`, 0o644);

    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');
    const backupPath = await createBackup();

    expect((await fs.stat(`${dbPath}-wal`)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(`${dbPath}-shm`)).mode & 0o777).toBe(0o600);

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true });
    const restoreDbPath = path.join(restoreDir, 'homemail.db');
    const restoreLive = new Database(restoreDbPath);
    restoreLive.pragma('journal_mode = WAL');
    restoreLive.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    await fs.chmod(`${restoreDbPath}-wal`, 0o644);
    await fs.chmod(`${restoreDbPath}-shm`, 0o644);

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: path.join(restoreDir, 'backups'),
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    const restoreBackupDir = path.join(restoreDir, 'backups');
    await fs.mkdir(restoreBackupDir, { recursive: true });
    await fs.copyFile(backupPath, path.join(restoreBackupDir, path.basename(backupPath)));
    await restoreBackup(path.basename(backupPath));

    expect((await fs.stat(restoreDbPath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(`${restoreDbPath}-wal`)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(`${restoreDbPath}-shm`)).mode & 0o777).toBe(0o600);
    restoreLive.close();
    live.close();
  });
});

describe('CLI backup encryption key', () => {
  it('refuses to create a backup without a key of at least 32 characters', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await writeFixture(dataDir);
    process.env = { ...originalEnv, DATA_DIR: dataDir, BACKUP_DIR: backupDir };
    delete process.env.BACKUP_ENCRYPTION_KEY;
    delete process.env.SESSION_SECRET;
    vi.resetModules();
    const { createBackup } = await import('../backup');

    await expect(createBackup()).rejects.toThrow(/BACKUP_ENCRYPTION_KEY/);
    await expect(fs.access(backupDir)).rejects.toThrow();

    process.env.BACKUP_ENCRYPTION_KEY = 'too-short';
    await expect(createBackup()).rejects.toThrow(/at least 32 characters/);
  });

  it('refuses to restore without a key of at least 32 characters', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(path.join(backupDir, 'backup-2026.tar.gz'), Buffer.alloc(64));
    process.env = { ...originalEnv, DATA_DIR: dataDir, BACKUP_DIR: backupDir };
    delete process.env.BACKUP_ENCRYPTION_KEY;
    delete process.env.SESSION_SECRET;
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    await expect(restoreBackup('backup-2026.tar.gz')).rejects.toThrow(/BACKUP_ENCRYPTION_KEY/);

    process.env.BACKUP_ENCRYPTION_KEY = 'too-short';
    await expect(restoreBackup('backup-2026.tar.gz')).rejects.toThrow(/at least 32 characters/);
  });

  it('rejects a short key even when the data directory is empty', async () => {
    const dataDir = path.join(workDir, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: path.join(dataDir, 'backups'),
      BACKUP_ENCRYPTION_KEY: 'too-short',
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');

    await expect(createBackup()).rejects.toThrow(/at least 32 characters/);
  });

  it('round-trips a backup when only SESSION_SECRET is set', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await writeFixture(dataDir);
    process.env = { ...originalEnv, DATA_DIR: dataDir, BACKUP_DIR: backupDir, SESSION_SECRET: ENCRYPTION_KEY };
    delete process.env.BACKUP_ENCRYPTION_KEY;
    vi.resetModules();
    const { createBackup } = await import('../backup');
    const backupPath = await createBackup();

    const restoreDir = path.join(workDir, 'restored');
    process.env.DATA_DIR = restoreDir;
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup(path.basename(backupPath));

    await expect(
      fs.readFile(path.join(restoreDir, 'legacy-json-backup', 'sessions.json'), 'utf-8'),
    ).resolves.toContain('marker-sessions');
    const archive = await decryptBackupFile(backupPath, ENCRYPTION_KEY);
    expect(archive.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
  });
});


describe('CLI mixed archive and permission guarantees', () => {
  it('refuses to back up a directory with both a database and root legacy files', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const db = new Database(path.join(dataDir, 'homemail.db'));
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.close();
    await fs.writeFile(
      path.join(dataDir, 'oauth_tokens.enc'),
      encryptSlotValue(
        JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'token' } }),
        ENCRYPTION_KEY,
      ),
    );
    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');

    await expect(createBackup()).rejects.toThrow(/legacy data files|migration/i);
    const entries = await fs.readdir(backupDir);
    expect(entries.filter((entry) => entry.startsWith('backup-'))).toEqual([]);
  });

  it('rejects restoring a mixed archive with OAuth files when SESSION_SECRET is missing', async () => {
    const backupDir = path.join(workDir, 'backups');
    const snapshot = await createSnapshotDatabaseBuffer((db) => {
      db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.prepare("INSERT INTO meta VALUES ('snapshot', 'old')").run();
    });
    const encryptedTokens = encryptSlotValue(
      JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'marker-token' } }),
      'legacy-session-secret-at-least-32-chars',
    );
    await writeLegacyArchive(backupDir, {
      'homemail.db': snapshot,
      'oauth_tokens.enc': encryptedTokens,
      'labels_account-1.json': JSON.stringify([{ id: 'label-1' }]),
    });

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true, mode: 0o700 });
    const existing = new Database(path.join(restoreDir, 'homemail.db'));
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'kept');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    delete process.env.SESSION_SECRET;
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow(
      /SESSION_SECRET|oauth_tokens\.enc/,
    );

    const live = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      expect(live.prepare("SELECT value FROM meta WHERE key = 'live'").get()).toEqual({
        value: 'kept',
      });
      expect(live.prepare("SELECT value FROM meta WHERE key = 'snapshot'").get()).toBeUndefined();
    } finally {
      live.close();
    }
    await expect(fs.access(path.join(restoreDir, 'oauth_tokens.enc'))).rejects.toThrow();
    await expect(fs.access(path.join(restoreDir, 'labels_account-1.json'))).rejects.toThrow();
    await expect(fs.access(path.join(restoreDir, 'legacy-json-backup'))).rejects.toThrow();
  });

  it('imports legacy OAuth files into an incomplete database snapshot', async () => {
    const backupDir = path.join(workDir, 'backups');
    const sessionSecret = 'legacy-session-secret-at-least-32-chars';
    const snapshot = await createSnapshotDatabaseBuffer((db) => {
      db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE storage_slots (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          encrypted INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
      `);
      db.prepare("INSERT INTO meta VALUES ('snapshot', 'old')").run();
    });
    const encryptedTokens = encryptSlotValue(
      JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'marker-token' } }),
      sessionSecret,
    );
    await writeLegacyArchive(backupDir, {
      'homemail.db': snapshot,
      'oauth_tokens.enc': encryptedTokens,
      'labels_account-1.json': JSON.stringify([{ id: 'label-1', name: 'Label' }]),
    });

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true, mode: 0o700 });
    const existing = new Database(path.join(restoreDir, 'homemail.db'));
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'replaced');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: sessionSecret,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup('backup-legacy.tar.gz');

    const restored = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const tokenRow = restored
        .prepare('SELECT value, encrypted FROM storage_slots WHERE key = ?')
        .get('oauth-tokens') as { value: string; encrypted: number } | undefined;
      expect(tokenRow).toEqual({ value: encryptedTokens, encrypted: 1 });
      expect(decryptSlotValue(tokenRow!.value, sessionSecret)).toContain('marker-token');
      const labelRow = restored
        .prepare('SELECT value FROM storage_slots WHERE key = ?')
        .get('labels:account-1') as { value: string } | undefined;
      expect(JSON.parse(labelRow?.value ?? 'null')).toEqual([{ id: 'label-1', name: 'Label' }]);
      expect(restored.prepare("SELECT 1 FROM meta WHERE key = 'live'").get()).toBeUndefined();
      expect(
        restored.prepare("SELECT 1 FROM meta WHERE key = 'legacy-json-migrated'").get(),
      ).toBeDefined();
    } finally {
      restored.close();
    }
    await expect(
      fs.readFile(path.join(restoreDir, 'legacy-json-backup', 'oauth_tokens.enc'), 'utf-8'),
    ).resolves.toBe(encryptedTokens);
    await expect(
      fs.access(path.join(restoreDir, 'legacy-json-backup', 'labels_account-1.json')),
    ).resolves.toBeUndefined();
    await expect(fs.access(path.join(restoreDir, 'oauth_tokens.enc'))).rejects.toThrow();
  });

  it('preserves the snapshot when a mixed archive already marked migration complete', async () => {
    const backupDir = path.join(workDir, 'backups');
    const snapshot = await createSnapshotDatabaseBuffer((db) => {
      db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE storage_slots (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          encrypted INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
      `);
      db.prepare("INSERT INTO meta VALUES ('legacy-json-migrated', 'done')").run();
      db.prepare(
        'INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)',
      ).run('labels:account-1', JSON.stringify([{ id: 'snapshot-label' }]), Date.now());
    });
    await writeLegacyArchive(backupDir, {
      'homemail.db': snapshot,
      'labels_account-1.json': JSON.stringify([{ id: 'legacy-label' }]),
    });

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true, mode: 0o700 });
    const existing = new Database(path.join(restoreDir, 'homemail.db'));
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'replaced');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup('backup-legacy.tar.gz');

    const restored = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const labels = restored
        .prepare('SELECT value FROM storage_slots WHERE key = ?')
        .get('labels:account-1') as { value: string } | undefined;
      expect(JSON.parse(labels?.value ?? 'null')).toEqual([{ id: 'snapshot-label' }]);
      expect(restored.prepare("SELECT 1 FROM meta WHERE key = 'live'").get()).toBeUndefined();
    } finally {
      restored.close();
    }
    await expect(
      fs.readFile(path.join(restoreDir, 'legacy-json-backup', 'labels_account-1.json'), 'utf-8'),
    ).resolves.toContain('legacy-label');
  });

  it('preserves fresh OAuth tokens when a mixed archive repeats an old encrypted file', async () => {
    const backupDir = path.join(workDir, 'backups');
    const sessionSecret = 'legacy-session-secret-at-least-32-chars';
    const freshEncrypted = encryptSlotValue(
      JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'fresh-token' } }),
      sessionSecret,
    );
    const oldEncrypted = encryptSlotValue(
      JSON.stringify({ 'account-1': { accountId: 'account-1', accessToken: 'old-token' } }),
      sessionSecret,
    );
    const snapshot = await createSnapshotDatabaseBuffer((db) => {
      db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE storage_slots (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          encrypted INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
      `);
      db.prepare(
        'INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 1, ?)',
      ).run('oauth-tokens', freshEncrypted, Date.now());
    });
    await writeLegacyArchive(backupDir, {
      'homemail.db': snapshot,
      'oauth_tokens.enc': oldEncrypted,
      'labels_account-1.json': JSON.stringify([{ id: 'label-1' }]),
    });

    const restoreDir = path.join(workDir, 'restored');
    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: sessionSecret,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup('backup-legacy.tar.gz');

    const restored = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const tokenRow = restored
        .prepare('SELECT value, encrypted FROM storage_slots WHERE key = ?')
        .get('oauth-tokens') as { value: string; encrypted: number } | undefined;
      expect(tokenRow).toEqual({ value: freshEncrypted, encrypted: 1 });
      expect(decryptSlotValue(tokenRow!.value, sessionSecret)).toContain('fresh-token');
      const labelRow = restored
        .prepare('SELECT value FROM storage_slots WHERE key = ?')
        .get('labels:account-1') as { value: string } | undefined;
      expect(JSON.parse(labelRow?.value ?? 'null')).toEqual([{ id: 'label-1' }]);
      expect(
        restored.prepare("SELECT 1 FROM meta WHERE key = 'legacy-json-migrated'").get(),
      ).toBeDefined();
    } finally {
      restored.close();
    }
    await expect(
      fs.readFile(path.join(restoreDir, 'legacy-json-backup', 'oauth_tokens.enc'), 'utf-8'),
    ).resolves.toBe(oldEncrypted);
  });

  it('backs up and restores a completed database with a leftover corrupt legacy JSON', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(workDir, 'backups');
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const db = new Database(path.join(dataDir, 'homemail.db'));
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE storage_slots (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        encrypted INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
    db.prepare("INSERT INTO meta VALUES ('legacy-json-migrated', 'done')").run();
    db.prepare(
      'INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)',
    ).run('labels:account-1', JSON.stringify([{ id: 'fresh-label' }]), Date.now());
    db.close();
    const corruptFile = path.join(dataDir, 'filter-jobs.json');
    await fs.writeFile(corruptFile, '[{"id":"keep"');

    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');
    const backupPath = await createBackup();
    expect(backupPath).not.toBe('');

    const restoreDir = path.join(workDir, 'restored');
    const restoreBackupDir = path.join(restoreDir, 'backups');
    await fs.mkdir(restoreBackupDir, { recursive: true, mode: 0o700 });
    await fs.copyFile(backupPath, path.join(restoreBackupDir, path.basename(backupPath)));
    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: restoreBackupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup(path.basename(backupPath));

    const restored = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const labels = restored
        .prepare('SELECT value FROM storage_slots WHERE key = ?')
        .get('labels:account-1') as { value: string } | undefined;
      expect(JSON.parse(labels?.value ?? 'null')).toEqual([{ id: 'fresh-label' }]);
    } finally {
      restored.close();
    }
    await expect(
      fs.readFile(path.join(restoreDir, 'legacy-json-backup', 'filter-jobs.json'), 'utf-8'),
    ).resolves.toBe('[{"id":"keep"');
  });

  it('rolls back snapshot replacement when schema preparation inside the transaction fails', async () => {
    const backupDir = path.join(workDir, 'backups');
    const snapshot = await createSnapshotDatabaseBuffer((db) => {
      db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE contacts (
          account_id TEXT NOT NULL,
          id TEXT NOT NULL,
          email_lower TEXT NOT NULL,
          name_lower TEXT,
          data TEXT NOT NULL,
          position INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (account_id, id)
        );
        CREATE TABLE contacts_fts (broken TEXT NOT NULL);
      `);
      db.prepare("INSERT INTO meta VALUES ('snapshot', 'broken')").run();
      db.prepare(
        'INSERT INTO contacts (account_id, id, email_lower, name_lower, data, position) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('account-1', 'contact-1', 'alice@example.test', 'alice', '{}', 0);
    });
    await writeLegacyArchive(backupDir, { 'homemail.db': snapshot });

    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true, mode: 0o700 });
    const existing = new Database(path.join(restoreDir, 'homemail.db'));
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'kept');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow();

    const live = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      expect(live.prepare("SELECT value FROM meta WHERE key = 'live'").get()).toEqual({
        value: 'kept',
      });
      expect(live.prepare("SELECT 1 FROM meta WHERE key = 'snapshot'").get()).toBeUndefined();
    } finally {
      live.close();
    }
  });

  it('rebuilds a corrupt equal-count contacts_fts while restoring a snapshot', async () => {
    const backupDir = path.join(workDir, 'backups');
    const snapshot = await createSnapshotDatabaseBuffer((db) => {
      db.exec(`
        CREATE TABLE contacts (
          account_id TEXT NOT NULL,
          id TEXT NOT NULL,
          email_lower TEXT NOT NULL,
          name_lower TEXT,
          data TEXT NOT NULL,
          position INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (account_id, id)
        );
        CREATE VIRTUAL TABLE contacts_fts USING fts5(
          account_id UNINDEXED,
          id UNINDEXED,
          email,
          name,
          tokenize='trigram'
        );
      `);
      const insertContact = db.prepare(
        'INSERT INTO contacts (account_id, id, email_lower, name_lower, data, position) VALUES (?, ?, ?, ?, ?, ?)',
      );
      insertContact.run('account-1', '1', 'alice@example.test', 'alice', '{"id":"1"}', 0);
      insertContact.run('account-1', '2', 'bob@example.test', 'bob', '{"id":"2"}', 1);
      const insertFts = db.prepare(
        'INSERT INTO contacts_fts (account_id, id, email, name) VALUES (?, ?, ?, ?)',
      );
      insertFts.run('account-1', '1', 'alice@example.test', 'alice');
      insertFts.run('account-1', '1', 'alice@example.test', 'alice');
    });
    await writeLegacyArchive(backupDir, { 'homemail.db': snapshot });

    const restoreDir = path.join(workDir, 'restored');
    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: restoreDir + '/backups',
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    const restoreBackupDir = path.join(restoreDir, 'backups');
    await fs.mkdir(restoreBackupDir, { recursive: true, mode: 0o700 });
    await fs.copyFile(
      path.join(backupDir, 'backup-legacy.tar.gz'),
      path.join(restoreBackupDir, 'backup-legacy.tar.gz'),
    );
    await restoreBackup('backup-legacy.tar.gz');

    const restored = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const bob = restored
        .prepare('SELECT id FROM contacts_fts WHERE contacts_fts MATCH ? ORDER BY id')
        .all('"bob"') as Array<{ id: string }>;
      expect(bob.map((row) => row.id)).toEqual(['2']);
      const alice = restored
        .prepare('SELECT id FROM contacts_fts WHERE contacts_fts MATCH ?')
        .all('"alice"') as Array<{ id: string }>;
      expect(alice.map((row) => row.id)).toEqual(['1']);
      const count = (
        restored.prepare('SELECT COUNT(*) AS count FROM contacts_fts').get() as { count: number }
      ).count;
      expect(count).toBe(2);
    } finally {
      restored.close();
    }
  });

  it('creates missing data and backup directories owner-only', async () => {
    const dataDir = path.join(workDir, 'missing-data');
    const backupDir = path.join(dataDir, 'backups');
    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    const originalUmask = process.umask(0);
    vi.resetModules();
    try {
      const { createBackup } = await import('../backup');
      await expect(createBackup()).resolves.toBe('');
      expect((await fs.stat(dataDir)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(backupDir)).mode & 0o777).toBe(0o700);
    } finally {
      process.umask(originalUmask);
    }
  });

  it('fails backup when database permissions cannot be tightened', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(dataDir, 'backups');
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDir, 'homemail.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.close();
    await fs.chmod(dbPath, 0o644);

    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');
    const realChmod = fs.chmod.bind(fs);
    const chmodSpy = vi.spyOn(fs, 'chmod').mockImplementation(((filePath: unknown, mode: unknown) => {
      if (String(filePath) === dbPath) {
        return Promise.reject(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
      }
      return realChmod(
        filePath as Parameters<typeof fs.chmod>[0],
        mode as Parameters<typeof fs.chmod>[1],
      );
    }) as typeof fs.chmod);

    try {
      await expect(createBackup()).rejects.toThrow(/permissions/i);
    } finally {
      chmodSpy.mockRestore();
    }
  });

  it('fails restore when target database permissions cannot be tightened', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, {
      'labels_account-1.json': JSON.stringify([{ id: 'label-1' }]),
    });
    const restoreDir = path.join(workDir, 'restored');
    await fs.mkdir(restoreDir, { recursive: true, mode: 0o700 });
    const liveDbPath = path.join(restoreDir, 'homemail.db');
    const existing = new Database(liveDbPath);
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'kept');
    `);
    existing.close();
    await fs.chmod(liveDbPath, 0o644);

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    const realChmod = fs.chmod.bind(fs);
    const chmodSpy = vi.spyOn(fs, 'chmod').mockImplementation(((filePath: unknown, mode: unknown) => {
      if (String(filePath) === liveDbPath) {
        return Promise.reject(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
      }
      return realChmod(
        filePath as Parameters<typeof fs.chmod>[0],
        mode as Parameters<typeof fs.chmod>[1],
      );
    }) as typeof fs.chmod);

    try {
      await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow(/permissions/i);
    } finally {
      chmodSpy.mockRestore();
    }
    const live = new Database(liveDbPath, { readonly: true });
    try {
      expect(live.prepare("SELECT value FROM meta WHERE key = 'live'").get()).toEqual({
        value: 'kept',
      });
    } finally {
      live.close();
    }
  });

  it('rejects restoring when the destination legacy backup directory is a symlink', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, {
      'labels_account-1.json': JSON.stringify([{ id: 'label-1' }]),
    });
    const restoreDir = path.join(workDir, 'restored');
    const outsideDir = path.join(workDir, 'outside');
    await fs.mkdir(restoreDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(outsideDir, { recursive: true, mode: 0o700 });
    await fs.symlink(outsideDir, path.join(restoreDir, 'legacy-json-backup'));
    const liveDbPath = path.join(restoreDir, 'homemail.db');
    const existing = new Database(liveDbPath);
    existing.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'kept');
    `);
    existing.close();

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow(/symlink/i);
    expect(await fs.readdir(outsideDir)).toEqual([]);
    const live = new Database(liveDbPath, { readonly: true });
    try {
      expect(live.prepare("SELECT value FROM meta WHERE key = 'live'").get()).toEqual({
        value: 'kept',
      });
    } finally {
      live.close();
    }
  });
});


describe('CLI restore symlink database target', () => {
  it('rejects restoring when target homemail.db is a symlink and keeps target permissions', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, {
      'labels_account-1.json': JSON.stringify([{ id: 'label-1' }]),
    });
    const restoreDir = path.join(workDir, 'restored');
    const outsideDir = path.join(workDir, 'outside');
    await fs.mkdir(restoreDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(outsideDir, { recursive: true, mode: 0o700 });
    const realDbPath = path.join(outsideDir, 'real-homemail.db');
    const realDb = new Database(realDbPath);
    realDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('live', 'kept');
    `);
    realDb.close();
    await fs.chmod(realDbPath, 0o644);
    await fs.symlink(realDbPath, path.join(restoreDir, 'homemail.db'));

    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');

    await expect(restoreBackup('backup-legacy.tar.gz')).rejects.toThrow(/symlink/i);
    expect((await fs.stat(realDbPath)).mode & 0o777).toBe(0o644);
    const target = new Database(realDbPath, { readonly: true });
    try {
      expect(target.prepare("SELECT value FROM meta WHERE key = 'live'").get()).toEqual({
        value: 'kept',
      });
    } finally {
      target.close();
    }
  });
});


describe('CLI corrupt legacy and symlink safeguards', () => {
  it('restores a valid snapshot and archives corrupt legacy data without a migration marker', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(workDir, 'backups');
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const db = new Database(path.join(dataDir, 'homemail.db'));
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE storage_slots (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        encrypted INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
    db.prepare(
      'INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)',
    ).run('labels:account-1', JSON.stringify([{ id: 'fresh-label' }]), Date.now());
    db.close();
    await fs.writeFile(path.join(dataDir, 'filter-jobs.json'), '[{"id":"keep"');

    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');
    const backupPath = await createBackup();
    expect(backupPath).not.toBe('');

    const restoreDir = path.join(workDir, 'restored');
    const restoreBackupDir = path.join(restoreDir, 'backups');
    await fs.mkdir(restoreBackupDir, { recursive: true, mode: 0o700 });
    await fs.copyFile(backupPath, path.join(restoreBackupDir, path.basename(backupPath)));
    process.env = {
      ...originalEnv,
      DATA_DIR: restoreDir,
      BACKUP_DIR: restoreBackupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
      SESSION_SECRET: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { restoreBackup } = await import('../restore');
    await restoreBackup(path.basename(backupPath));

    const restored = new Database(path.join(restoreDir, 'homemail.db'), { readonly: true });
    try {
      const labels = restored
        .prepare('SELECT value FROM storage_slots WHERE key = ?')
        .get('labels:account-1') as { value: string } | undefined;
      expect(JSON.parse(labels?.value ?? 'null')).toEqual([{ id: 'fresh-label' }]);
      expect(restored.prepare("SELECT 1 FROM meta WHERE key = 'legacy-json-migrated'").get()).toBeUndefined();
    } finally {
      restored.close();
    }
    await expect(
      fs.readFile(path.join(restoreDir, 'legacy-json-backup', 'filter-jobs.json'), 'utf-8'),
    ).resolves.toBe('[{"id":"keep"');
  });

  it('fails backup on a symlink database without changing the target permissions', async () => {
    const dataDir = path.join(workDir, 'data');
    const backupDir = path.join(workDir, 'backups');
    const outsideDir = path.join(workDir, 'outside');
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(outsideDir, { recursive: true, mode: 0o700 });
    const realDbPath = path.join(outsideDir, 'real-homemail.db');
    const realDb = new Database(realDbPath);
    realDb.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    realDb.close();
    await fs.chmod(realDbPath, 0o644);
    await fs.symlink(realDbPath, path.join(dataDir, 'homemail.db'));

    process.env = {
      ...originalEnv,
      DATA_DIR: dataDir,
      BACKUP_DIR: backupDir,
      BACKUP_ENCRYPTION_KEY: ENCRYPTION_KEY,
    };
    vi.resetModules();
    const { createBackup } = await import('../backup');
    await expect(createBackup()).rejects.toThrow(/symlink/i);
    expect((await fs.stat(realDbPath)).mode & 0o777).toBe(0o644);
  });
});
