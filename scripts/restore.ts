import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { createStorageSchema } from '@/lib/database';
import { migrateLegacyJsonData } from '@/lib/legacy-json-migration';

const execFileAsync = promisify(execFile);

const DATA_DIR = process.env.DATA_DIR || (process.env.NODE_ENV === 'production' ? '/app/data' : path.join(process.cwd(), 'data'));
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;
const SALT_LENGTH = 16;
const MIN_ENCRYPTION_KEY_LENGTH = 32;
const DATABASE_FILENAME = 'homemail.db';
const LEGACY_SALT = 'backup-salt';

/** Prefix of the archive format that carries a per-archive key salt. */
const BACKUP_MAGIC = Buffer.from('HOMEMAIL-BACKUP-V2\n', 'utf8');

/** Modes applied to what a restore writes, matching the runtime's owner-only data files. */
const RESTORED_FILE_MODE = 0o600;
const RESTORED_DIR_MODE = 0o700;

function getEncryptionSecret(): string {
  const secret = process.env.BACKUP_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error('BACKUP_ENCRYPTION_KEY or SESSION_SECRET is required to decrypt backups');
  }
  if (secret.length < MIN_ENCRYPTION_KEY_LENGTH) {
    throw new Error(`Backup encryption key must be at least ${MIN_ENCRYPTION_KEY_LENGTH} characters long`);
  }
  return secret;
}

/**
 * Decrypt an archive in either the current salted format or the older format
 * that derived its key from a fixed salt.
 *
 * Args:
 *   encryptedData: Raw backup file bytes.
 *   secret: Backup encryption secret.
 *
 * Returns:
 *   Decompressed tar archive bytes.
 */
async function decryptBackup(encryptedData: Buffer, secret: string): Promise<Buffer> {
  const hasHeader =
    encryptedData.length >= BACKUP_MAGIC.length &&
    encryptedData.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC);

  let key: Buffer;
  let offset: number;
  if (hasHeader) {
    offset = BACKUP_MAGIC.length + SALT_LENGTH;
    if (encryptedData.length < offset + IV_LENGTH + TAG_LENGTH) {
      throw new Error('Invalid encrypted backup data');
    }
    const salt = encryptedData.subarray(BACKUP_MAGIC.length, offset);
    key = crypto.scryptSync(secret, salt, 32);
  } else {
    offset = 0;
    if (encryptedData.length < IV_LENGTH + TAG_LENGTH) {
      throw new Error('Invalid encrypted backup data');
    }
    key = crypto.scryptSync(secret, LEGACY_SALT, 32);
  }

  const iv = encryptedData.subarray(offset, offset + IV_LENGTH);
  const tag = encryptedData.subarray(offset + IV_LENGTH, offset + IV_LENGTH + TAG_LENGTH);
  const encrypted = encryptedData.subarray(offset + IV_LENGTH + TAG_LENGTH);

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);

  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

async function listBackups(): Promise<string[]> {
  try {
    const files = await fs.readdir(BACKUP_DIR);
    return files
      .filter((f) => f.startsWith('backup-') && f.endsWith('.tar.gz'))
      .sort()
      .reverse();
  } catch (error) {
    console.error('Failed to list backups:', error);
    return [];
  }
}

/**
 * Restrict a freshly extracted archive tree to its owner.
 *
 * `tar` restores the modes stored in the archive, and an archive written before
 * the application made its data files owner-only carries `0644` entries, so
 * leaving them as packed would make sessions, OAuth tokens and account settings
 * readable by every local user despite the runtime writing `0600` since. The
 * modes match what the runtime applies to the data directory.
 *
 * Called on the staging tree, where every entry came from the archive: files the
 * data directory already held keep the permissions their owner gave them.
 *
 * Args:
 *   dir: Directory to restrict, walked recursively.
 */
async function restrictRestoredPermissions(dir: string): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      await fs.chmod(entryPath, RESTORED_DIR_MODE);
      await restrictRestoredPermissions(entryPath);
    } else {
      await fs.chmod(entryPath, RESTORED_FILE_MODE);
    }
  }
}

/**
 * Move an already restricted archive tree into the data directory.
 *
 * Restored entries replace the ones the data directory holds under the same
 * name, which is what extracting the archive over it did before, while anything
 * the archive does not contain is left alone. Every replacement lands through a
 * rename, so a live file is never removed before its successor is complete and
 * a failed restore leaves the data it was replacing in place.
 *
 * Args:
 *   sourceDir: Staging directory holding the extracted archive.
 *   targetDir: Data directory to move the entries into.
 */
async function moveRestoredEntries(sourceDir: string, targetDir: string): Promise<void> {
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });

  for (const entry of entries) {
    const source = path.join(sourceDir, entry.name);
    const target = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      await fs.mkdir(target, { recursive: true, mode: RESTORED_DIR_MODE });
      // mkdir leaves an existing directory's mode untouched, and a directory the
      // archive restores must end up as restricted as one it creates.
      await fs.chmod(target, RESTORED_DIR_MODE);
      await moveRestoredEntries(source, target);
      continue;
    }

    try {
      // Renaming over an existing name replaces it atomically.
      await fs.rename(source, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      // The staging directory sits under the OS temp directory, which is often a
      // different filesystem from the data volume, and rename cannot cross one.
      // The copy is staged beside its destination and renamed into place for the
      // same reason: a copy that fails partway must not become the live file. It
      // is chmod'ed explicitly because a copy takes its mode from the umask
      // rather than from the source.
      const tempTarget = `${target}.tmp.${process.pid}.${crypto.randomUUID()}`;
      try {
        await fs.copyFile(source, tempTarget);
        await fs.chmod(tempTarget, RESTORED_FILE_MODE);
        await fs.rename(tempTarget, target);
      } catch (copyError) {
        await fs.rm(tempTarget, { force: true });
        throw copyError;
      }
      await fs.unlink(source);
    }
  }
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

async function moveRemainingLegacyFilesToBackup(stagingDir: string): Promise<void> {
  const entries = await fs.readdir(stagingDir, { withFileTypes: true });
  const legacyFiles = entries.filter(
    (entry) => entry.isFile() && (entry.name.endsWith('.json') || entry.name.endsWith('.enc')),
  );
  if (legacyFiles.length === 0) return;

  const legacyDir = path.join(stagingDir, 'legacy-json-backup');
  await fs.mkdir(legacyDir, { recursive: true, mode: RESTORED_DIR_MODE });
  for (const entry of legacyFiles) {
    await fs.rename(path.join(stagingDir, entry.name), path.join(legacyDir, entry.name));
  }
}

function assertDatabaseHasImportedData(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND name NOT LIKE 'sqlite_%'
           AND name NOT IN ('meta', 'storage_locks')
           AND name NOT LIKE 'contacts_fts_%'`,
      )
      .all() as Array<{ name: string }>;
    const hasRow = tables.some((table) =>
      Boolean(db.prepare(`SELECT 1 FROM ${quoteIdentifier(table.name)} LIMIT 1`).get()),
    );
    if (!hasRow) {
      throw new Error('Legacy backup contains no importable data');
    }
  } finally {
    db.close();
  }
}

/**
 * Replace the contents of the live database with the restored snapshot in one
 * transaction.
 *
 * Copying pages through the same SQLite database, rather than renaming files
 * behind running workers, means open connections observe either the old or the
 * restored generation and the WAL sidecars stay coherent. The snapshot is
 * verified first so a corrupt archive never replaces the live store.
 *
 * Args:
 *   snapshotPath: Extracted database snapshot from the archive.
 *   targetPath: Live HomeMail database path inside DATA_DIR.
 */
async function restoreDatabaseSnapshot(snapshotPath: string, targetPath: string): Promise<void> {
  const snapshot = new Database(snapshotPath, { readonly: true, fileMustExist: true });
  try {
    const integrity = snapshot.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error('Backup database failed integrity check');
    }
  } finally {
    snapshot.close();
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true, mode: RESTORED_DIR_MODE });
  const destination = new Database(targetPath);
  try {
    destination.pragma('busy_timeout = 5000');
    destination.pragma('foreign_keys = OFF');
    const escaped = snapshotPath.replace(/'/g, "''");
    destination.exec(`ATTACH DATABASE '${escaped}' AS restored`);

    try {
      const restoredTables = (
        destination
          .prepare(
            "SELECT name, sql FROM restored.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name",
          )
          .all() as Array<{ name: string; sql: string }>
      ).filter((table) => table.name !== 'storage_locks');
      const restoredIndexes = destination
        .prepare(
          "SELECT sql FROM restored.sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name != 'storage_locks' ORDER BY name",
        )
        .all() as Array<{ sql: string }>;
      const restoredTriggers = destination
        .prepare(
          "SELECT sql FROM restored.sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL AND tbl_name != 'storage_locks' ORDER BY name",
        )
        .all() as Array<{ sql: string }>;
      const existingTables = destination
        .prepare(
          "SELECT name, sql FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string; sql: string }>;

      const isVirtualTable = (sql: string): boolean =>
        sql.trimStart().toUpperCase().startsWith('CREATE VIRTUAL TABLE');
      const restoredVirtualTables = restoredTables.filter((table) => isVirtualTable(table.sql));
      const restoredVirtualNames = new Set(restoredVirtualTables.map((table) => table.name));
      const isShadowTable = (name: string): boolean =>
        [...restoredVirtualNames].some((virtualName) => name.startsWith(`${virtualName}_`));
      const restoredBaseTables = restoredTables.filter(
        (table) => !restoredVirtualNames.has(table.name) && !isShadowTable(table.name),
      );
      const existingVirtualTables = existingTables.filter(
        (table) => isVirtualTable(table.sql) && table.name !== 'storage_locks',
      );

      destination.exec('BEGIN IMMEDIATE');
      try {
        // Virtual tables own shadow tables; drop them first so their automatic
        // cleanup runs before the remaining drop statements.
        for (const table of existingVirtualTables) {
          destination.exec(`DROP TABLE IF EXISTS main.${quoteIdentifier(table.name)}`);
        }
        const remainingExisting = destination
          .prepare(
            "SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all() as Array<{ name: string }>;
        for (const table of remainingExisting) {
          if (table.name === 'storage_locks') continue;
          destination.exec(`DROP TABLE IF EXISTS main.${quoteIdentifier(table.name)}`);
        }
        for (const table of restoredBaseTables) {
          destination.exec(table.sql);
        }
        for (const table of restoredBaseTables) {
          const identifier = quoteIdentifier(table.name);
          destination.exec(`INSERT INTO main.${identifier} SELECT * FROM restored.${identifier}`);
        }
        for (const table of restoredVirtualTables) {
          destination.exec(table.sql);
        }
        for (const table of restoredVirtualTables) {
          const identifier = quoteIdentifier(table.name);
          destination.exec(`INSERT INTO main.${identifier} SELECT * FROM restored.${identifier}`);
        }
        for (const index of restoredIndexes) {
          destination.exec(index.sql);
        }
        for (const trigger of restoredTriggers) {
          destination.exec(trigger.sql);
        }
        // The restore must not clear in-flight leases held by running workers.
        destination.exec(`
          CREATE TABLE IF NOT EXISTS storage_locks (
            key TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            expires_at INTEGER NOT NULL
          );
        `);
        destination.exec('COMMIT');
      } catch (error) {
        try {
          destination.exec('ROLLBACK');
        } catch {
          // SQLite may have rolled the transaction back already.
        }
        throw error;
      }
    } finally {
      try {
        destination.exec('DETACH DATABASE restored');
      } catch {
        // Keep the restore error if detaching fails after a rollback.
      }
    }

    // A fresh destination is created in SQLite's default journal mode, and
    // the snapshot itself is standalone; the live store must stay in WAL.
    destination.pragma('journal_mode = WAL');
  } finally {
    destination.close();
  }

  try {
    await fs.chmod(targetPath, RESTORED_FILE_MODE);
  } catch {
    // Ownership may not allow chmod; the data itself is restored.
  }
}

/**
 * Restores an encrypted backup into the data directory.
 *
 * The archive contains only HomeMail's local `DATA_DIR`. Mailboxes, Sieve
 * scripts and OAuth provider state are not part of it: they live in Stalwart
 * and need their own backup on the mail server.
 *
 * Args:
 *   backupFileName: Name of a backup inside the backup directory.
 */
async function restoreBackup(backupFileName: string): Promise<void> {
  if (path.basename(backupFileName) !== backupFileName) {
    throw new Error(`Invalid backup file name: ${backupFileName}`);
  }

  const backupPath = path.join(BACKUP_DIR, backupFileName);

  try {
    await fs.access(backupPath);
  } catch {
    throw new Error(`Backup file not found: ${backupFileName}`);
  }

  const secret = getEncryptionSecret();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-restore-'));

  try {
    await fs.mkdir(DATA_DIR, { recursive: true });

    const encryptedData = await fs.readFile(backupPath);
    const decryptedData = await decryptBackup(encryptedData, secret);

    const tempArchivePath = path.join(tempDir, 'restore.tar.gz');
    await fs.writeFile(tempArchivePath, decryptedData, { mode: 0o600 });

    // Extracted beside the data directory rather than into it: an archive packed
    // with 0644 entries must never appear inside DATA_DIR with a readable mode,
    // not even between the extraction and the chmod that follows it.
    const stagingDir = path.join(tempDir, 'staged');
    await fs.mkdir(stagingDir, { mode: RESTORED_DIR_MODE });

    await execFileAsync('tar', ['-xzf', tempArchivePath, '-C', stagingDir]);
    await restrictRestoredPermissions(stagingDir);

    const stagedDatabase = path.join(stagingDir, DATABASE_FILENAME);
    let databaseSnapshotPath: string | null = null;
    try {
      await fs.access(stagedDatabase);
      databaseSnapshotPath = stagedDatabase;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    if (!databaseSnapshotPath) {
      // Pre-SQLite archives carry only legacy JSON files. Import them into a
      // temporary database so the restore path produces the same live SQLite
      // state instead of leaving files a migrated install would ignore.
      const rootEntries = await fs.readdir(stagingDir, { withFileTypes: true });
      const legacyFiles = rootEntries.filter(
        (entry) => entry.isFile() && (entry.name.endsWith('.json') || entry.name.endsWith('.enc')),
      );
      if (legacyFiles.length > 0) {
        const importedDbPath = path.join(tempDir, DATABASE_FILENAME);
        const importedDb = new Database(importedDbPath);
        let imported = false;
        try {
          createStorageSchema(importedDb);
          imported = await migrateLegacyJsonData(importedDb, stagingDir, { includeLegacyCwd: false });
        } finally {
          importedDb.close();
        }
        if (!imported) {
          throw new Error('Legacy backup contains no importable data');
        }
        assertDatabaseHasImportedData(importedDbPath);
        await moveRemainingLegacyFilesToBackup(stagingDir);
        databaseSnapshotPath = importedDbPath;
      }
    }

    if (databaseSnapshotPath) {
      if (databaseSnapshotPath === stagedDatabase) {
        const movedSnapshot = path.join(tempDir, 'snapshot.db');
        await fs.rename(stagedDatabase, movedSnapshot);
        databaseSnapshotPath = movedSnapshot;
      }
      for (const sidecar of [`${DATABASE_FILENAME}-wal`, `${DATABASE_FILENAME}-shm`, `${DATABASE_FILENAME}-journal`]) {
        await fs.rm(path.join(stagingDir, sidecar), { force: true });
      }
      await restoreDatabaseSnapshot(databaseSnapshotPath, path.join(DATA_DIR, DATABASE_FILENAME));
      for (const sidecar of [`${DATABASE_FILENAME}-wal`, `${DATABASE_FILENAME}-shm`, `${DATABASE_FILENAME}-journal`]) {
        await fs.rm(path.join(tempDir, sidecar), { force: true });
      }
    }

    await moveRestoredEntries(stagingDir, DATA_DIR);

    console.log(`Backup restored from: ${backupFileName}`);
  } catch (error) {
    console.error('Failed to restore backup:', error);
    throw error;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log('Available backups:');
    const backups = await listBackups();
    if (backups.length === 0) {
      console.log('No backups found');
      return;
    }
    backups.forEach((backup, index) => {
      console.log(`${index + 1}. ${backup}`);
    });
    return;
  }

  const backupFileName = args[0];

  try {
    console.log(`Restoring backup: ${backupFileName}`);
    await restoreBackup(backupFileName);
    console.log('Restore completed successfully');
  } catch (error) {
    console.error('Restore failed:', error);
    process.exit(1);
  }
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  main();
}

export { listBackups, restoreBackup };
