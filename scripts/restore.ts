import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DATA_DIR = process.env.DATA_DIR || (process.env.NODE_ENV === 'production' ? '/app/data' : path.join(process.cwd(), 'data'));
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;
const MIN_ENCRYPTION_KEY_LENGTH = 32;

/** Modes applied to what a restore writes, matching the runtime's owner-only data files. */
const RESTORED_FILE_MODE = 0o600;
const RESTORED_DIR_MODE = 0o700;

function getEncryptionKey(): Buffer {
  const secret = process.env.BACKUP_ENCRYPTION_KEY || process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error('BACKUP_ENCRYPTION_KEY or SESSION_SECRET is required to decrypt backups');
  }
  if (secret.length < MIN_ENCRYPTION_KEY_LENGTH) {
    throw new Error(`Backup encryption key must be at least ${MIN_ENCRYPTION_KEY_LENGTH} characters long`);
  }
  return crypto.scryptSync(secret, 'backup-salt', 32);
}

async function decryptBackup(encryptedData: Buffer): Promise<Buffer> {
  const key = getEncryptionKey();

  if (encryptedData.length < IV_LENGTH + TAG_LENGTH) {
    throw new Error('Invalid encrypted backup data');
  }

  const iv = encryptedData.subarray(0, IV_LENGTH);
  const tag = encryptedData.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const encrypted = encryptedData.subarray(IV_LENGTH + TAG_LENGTH);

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

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-restore-'));

  try {
    await fs.mkdir(DATA_DIR, { recursive: true });

    const encryptedData = await fs.readFile(backupPath);
    const decryptedData = await decryptBackup(encryptedData);

    const tempArchivePath = path.join(tempDir, 'restore.tar.gz');
    await fs.writeFile(tempArchivePath, decryptedData, { mode: 0o600 });

    // Extracted beside the data directory rather than into it: an archive packed
    // with 0644 entries must never appear inside DATA_DIR with a readable mode,
    // not even between the extraction and the chmod that follows it.
    const stagingDir = path.join(tempDir, 'staged');
    await fs.mkdir(stagingDir, { mode: RESTORED_DIR_MODE });

    await execFileAsync('tar', ['-xzf', tempArchivePath, '-C', stagingDir]);
    await restrictRestoredPermissions(stagingDir);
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
