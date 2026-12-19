import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { isLegacyOAuthFile } from '@/lib/legacy-json-migration';

const execFileAsync = promisify(execFile);

const DATA_DIR = process.env.DATA_DIR || (process.env.NODE_ENV === 'production' ? '/app/data' : path.join(process.cwd(), 'data'));
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups');
const BACKUP_RETENTION_DAYS = parseInt(process.env.BACKUP_RETENTION_DAYS || '30', 10);

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;
const SALT_LENGTH = 16;
const MIN_ENCRYPTION_KEY_LENGTH = 32;
const DATABASE_FILENAME = 'homemail.db';
const DATA_DIR_MODE = 0o700;
const DATA_FILE_MODE = 0o600;

/** Prefix of the archive format that carries a per-archive key salt. */
const BACKUP_MAGIC = Buffer.from('HOMEMAIL-BACKUP-V2\n', 'utf8');

/**
 * Files that are rebuilt on every start or whose stale copy is harmful after a
 * restore: atomic-write leftovers, process locks, SQLite sidecars and health
 * probes.
 */
const TRANSIENT_FILE_PATTERN = /(\.tmp\.|\.tmp$|\.lock$|-wal$|-shm$|-journal$|^\.health-check|^restore-temp\.tar\.gz$)/;

/**
 * Data files of removed features that a new archive must not carry.
 *
 * `credentials.enc` held the mailbox passwords of the password login that no
 * longer exists. An upgraded install still has the file, and it has no reader
 * left, so a backup would only keep an obsolete secret in rotation.
 */
const OBSOLETE_DATA_FILES = new Set(['credentials.enc']);
const LEGACY_MIGRATION_MARKER_KEY = 'legacy-json-migrated';

function getEncryptionSecret(): string {
  const secret = process.env.BACKUP_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error('BACKUP_ENCRYPTION_KEY or SESSION_SECRET is required to encrypt backups');
  }
  if (secret.length < MIN_ENCRYPTION_KEY_LENGTH) {
    throw new Error(`Backup encryption key must be at least ${MIN_ENCRYPTION_KEY_LENGTH} characters long`);
  }
  return secret;
}

async function encryptBackup(data: Buffer, secret: string): Promise<Buffer> {
  // A fresh salt per archive keeps precomputed tables useless across backups.
  const salt = crypto.randomBytes(SALT_LENGTH);
  const key = crypto.scryptSync(secret, salt, 32);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([BACKUP_MAGIC, salt, iv, tag, encrypted]);
}

/**
 * Reject a symbolic link before opening a database file or changing permissions.
 *
 * Args:
 *   filePath: Path to inspect.
 *   options: Set `missingOk` when the path may not exist yet.
 *
 * Raises:
 *   Error: The path is a symbolic link or cannot be inspected.
 */
async function assertNoSymlinkTarget(
  filePath: string,
  options: { missingOk?: boolean } = {},
): Promise<void> {
  try {
    const stats = await fs.lstat(filePath);
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing to use a symlink: ${filePath}`);
    }
  } catch (error) {
    if (options.missingOk && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
}

/**
 * Restrict a path to the expected owner-only mode and verify the result.
 *
 * Args:
 *   filePath: Path to tighten.
 *   mode: Expected permission bits.
 *   options: Set `missingOk` when the path may not exist yet.
 */
async function ensureOwnerOnly(
  filePath: string,
  mode: number,
  options: { missingOk?: boolean } = {},
): Promise<void> {
  let before;
  try {
    before = await fs.lstat(filePath);
  } catch (error) {
    if (options.missingOk && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  if (before.isSymbolicLink()) {
    throw new Error(`Refusing to use a symlink: ${filePath}`);
  }
  try {
    await fs.chmod(filePath, mode);
  } catch {
    // The check below decides whether the path is still too wide.
  }
  const stats = await fs.lstat(filePath);
  if (stats.isSymbolicLink()) {
    throw new Error(`Refusing to use a symlink: ${filePath}`);
  }
  const actual = stats.mode & 0o777;
  if (actual !== mode) {
    throw Object.assign(
      new Error(
        `Insecure permissions on ${filePath}: expected 0${mode.toString(8)}, got 0${actual.toString(8)}`,
      ),
      { code: 'STORAGE_INSECURE_PERMISSIONS' },
    );
  }
}

/**
 * Reject symbolic links at the database and sidecar paths before SQLite opens them.
 *
 * Args:
 *   dbPath: Live HomeMail database path.
 */
async function assertSafeDatabaseTargets(dbPath: string): Promise<void> {
  await Promise.all([
    assertNoSymlinkTarget(dbPath),
    assertNoSymlinkTarget(`${dbPath}-wal`, { missingOk: true }),
    assertNoSymlinkTarget(`${dbPath}-shm`, { missingOk: true }),
  ]);
}

/**
 * Ensure a directory exists as a real owner-only directory, rejecting a
 * symlink at the destination path.
 *
 * Args:
 *   dirPath: Directory to create or verify.
 */
async function ensureSafeDirectory(dirPath: string): Promise<void> {
  try {
    const stats = await fs.lstat(dirPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`Backup directory is not a regular directory: ${dirPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    await fs.mkdir(dirPath, { recursive: true, mode: DATA_DIR_MODE });
  }
  await ensureOwnerOnly(dirPath, DATA_DIR_MODE);
}

async function ensureBackupDir(): Promise<void> {
  try {
    await ensureSafeDirectory(BACKUP_DIR);
  } catch (error) {
    console.error('Failed to create backup directory:', error);
    throw error;
  }
}

/**
 * Tell whether the live database records a completed legacy JSON migration.
 *
 * Args:
 *   dbPath: Live HomeMail database file.
 *
 * Returns:
 *   True when the `legacy-json-migrated` marker exists.
 */
async function hasLegacyMigrationMarker(dbPath: string): Promise<boolean> {
  await assertSafeDatabaseTargets(dbPath);
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const metaTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .get();
    if (!metaTable) {
      return false;
    }
    return Boolean(
      db.prepare('SELECT 1 FROM meta WHERE key = ?').get(LEGACY_MIGRATION_MARKER_KEY),
    );
  } finally {
    db.close();
  }
}

/**
 * Lists the top-level entries of the data directory that belong in a backup.
 *
 * The data directory holds every persistent HomeMail file: the SQLite database,
 * security logs and any not-yet-migrated legacy JSON files. The backup
 * directory itself, transient files and the stores of removed features are
 * skipped. The database is copied through a consistent SQLite snapshot by
 * `createBackup`, never as a raw file with its WAL sidecars.
 *
 * Args:
 *   dataDir: Directory that holds the HomeMail data files.
 *   backupDir: Directory where backups are written; skipped when nested.
 *
 * Returns:
 *   Sorted entry names relative to `dataDir`.
 */
export async function listBackupEntries(dataDir: string, backupDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dataDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const relativeBackupDir = path.relative(path.resolve(dataDir), path.resolve(backupDir));
  const nestedBackupRoot =
    relativeBackupDir && !relativeBackupDir.startsWith('..') && !path.isAbsolute(relativeBackupDir)
      ? relativeBackupDir.split(path.sep)[0]
      : null;

  return entries
    .filter(
      (entry) =>
        !TRANSIENT_FILE_PATTERN.test(entry) &&
        !OBSOLETE_DATA_FILES.has(entry) &&
        entry !== nestedBackupRoot
    )
    .sort();
}

/**
 * Write a consistent snapshot of a live SQLite database into the staging tree.
 *
 * `VACUUM INTO` reads committed data including frames that still live in the
 * WAL file, so the snapshot does not need to copy or checkpoint the sidecars.
 * The live database is opened read-only and its file and WAL sidecars are
 * verified to be owner-only so reading a backup source never widens modes.
 *
 * Args:
 *   sourcePath: Live HomeMail database.
 *   destinationPath: File to create inside the backup staging directory.
 */
async function snapshotDatabase(sourcePath: string, destinationPath: string): Promise<void> {
  await assertSafeDatabaseTargets(sourcePath);
  const db = new Database(sourcePath, { readonly: true });
  try {
    db.pragma('busy_timeout = 5000');
    await Promise.all([
      ensureOwnerOnly(sourcePath, DATA_FILE_MODE),
      ensureOwnerOnly(`${sourcePath}-wal`, DATA_FILE_MODE, { missingOk: true }),
      ensureOwnerOnly(`${sourcePath}-shm`, DATA_FILE_MODE, { missingOk: true }),
    ]);
    const escaped = destinationPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
}

/**
 * Creates an encrypted archive of HomeMail's persistent data.
 *
 * Only the local `DATA_DIR` is covered. Mailboxes, Sieve scripts and OAuth
 * provider state live in Stalwart and must be backed up separately on the mail
 * server; restoring this archive does not bring mail back.
 *
 * Returns:
 *   Path of the encrypted backup, or an empty string when no data exists.
 */
async function createBackup(): Promise<string> {
  const secret = getEncryptionSecret();
  await ensureSafeDirectory(DATA_DIR);
  await ensureBackupDir();

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupName = `backup-${timestamp}.tar.gz`;
  const backupPath = path.join(BACKUP_DIR, backupName);

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-backup-'));
  const tempArchivePath = path.join(tempDir, 'backup.tar.gz');
  const stagingDir = path.join(tempDir, 'staging');

  try {
    const entries = await listBackupEntries(DATA_DIR, BACKUP_DIR);
    if (entries.length === 0) {
      console.log('No files to backup');
      return '';
    }
    if (entries.includes(DATABASE_FILENAME)) {
      const legacyOAuthEntries = entries.filter((entry) => isLegacyOAuthFile(entry));
      if (
        legacyOAuthEntries.length > 0 &&
        !(await hasLegacyMigrationMarker(path.join(DATA_DIR, DATABASE_FILENAME)))
      ) {
        throw new Error(
          `DATA_DIR contains an unmigrated legacy OAuth file (${legacyOAuthEntries.join(', ')}) alongside ${DATABASE_FILENAME}; complete the migration before backing up`,
        );
      }
    }

    await fs.mkdir(stagingDir, { mode: 0o700 });
    const stagedEntries: string[] = [];

    for (const entry of entries) {
      const source = path.join(DATA_DIR, entry);
      const destination = path.join(stagingDir, entry);
      if (entry === DATABASE_FILENAME) {
        await snapshotDatabase(source, destination);
        await ensureOwnerOnly(destination, DATA_FILE_MODE);
      } else {
        await fs.cp(source, destination, { recursive: true });
      }
      stagedEntries.push(entry);
    }

    // Prefixing with ./ keeps tar from reading an entry name as an option.
    const archiveEntries = stagedEntries.map((entry) => `./${entry}`);
    await execFileAsync('tar', ['-czf', tempArchivePath, '-C', stagingDir, ...archiveEntries]);

    const backupData = await fs.readFile(tempArchivePath);
    const encryptedData = await encryptBackup(backupData, secret);

    // Written through a temp file and renamed: the archive carries every secret
    // of the instance, so it must never exist with a umask-derived mode nor be
    // readable while half written.
    const tempBackupPath = `${backupPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
    try {
      await fs.writeFile(tempBackupPath, encryptedData, { mode: 0o600 });
      await ensureOwnerOnly(tempBackupPath, DATA_FILE_MODE);
      await fs.rename(tempBackupPath, backupPath);
      await ensureOwnerOnly(backupPath, DATA_FILE_MODE);
    } catch (error) {
      await fs.rm(tempBackupPath, { force: true });
      throw error;
    }

    console.log(`Backup created: ${backupPath}`);
    return backupPath;
  } catch (error) {
    console.error('Failed to create backup:', error);
    throw error;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function cleanupOldBackups(): Promise<void> {
  try {
    const files = await fs.readdir(BACKUP_DIR);
    const now = Date.now();
    const retentionMs = BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000;

    for (const file of files) {
      if (!file.startsWith('backup-') || !file.endsWith('.tar.gz')) {
        continue;
      }

      const filePath = path.join(BACKUP_DIR, file);
      try {
        const stats = await fs.stat(filePath);
        if (now - stats.mtime.getTime() > retentionMs) {
          await fs.unlink(filePath);
          console.log(`Deleted old backup: ${file}`);
        }
      } catch (error) {
        console.error(`Failed to delete backup ${file}:`, error);
      }
    }
  } catch (error) {
    console.error('Failed to cleanup old backups:', error);
  }
}

async function main() {
  try {
    console.log('Starting backup...');
    const backupPath = await createBackup();
    if (backupPath) {
      console.log(`Backup completed: ${backupPath}`);
    }
    await cleanupOldBackups();
    console.log('Backup process completed');
  } catch (error) {
    console.error('Backup failed:', error);
    process.exit(1);
  }
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  main();
}

export { createBackup, cleanupOldBackups };
