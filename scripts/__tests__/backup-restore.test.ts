import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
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

async function writeFixture(dataDir: string): Promise<void> {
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
    'labels_user.json': 'marker-labels',
    'messageLabels_user.json': 'marker-message-labels',
    'oauth_tokens.enc': 'marker-oauth-tokens',
    'oauth_states.enc': 'marker-oauth-states',
    // Left over from an install that still had the removed password login.
    'credentials.enc': 'marker-obsolete-passwords',
    'allScheduledMessages.json': 'marker-send-queue',
    'security-logs/app.log': 'marker-security-log',
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(dataDir, name), content);
  }
}

/** Decrypts a backup with the same key format the restore script uses. */
async function decryptBackupFile(filePath: string, key: string): Promise<Buffer> {
  const encrypted = await fs.readFile(filePath);
  const derived = crypto.scryptSync(key, 'backup-salt', 32);
  const iv = encrypted.subarray(0, 16);
  const tag = encrypted.subarray(16, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', derived, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted.subarray(32)), decipher.final()]);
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
      'security-logs/app.log',
    ];
    for (const name of restored) {
      await expect(fs.readFile(path.join(restoreDir, name), 'utf-8')).resolves.toContain('marker-');
    }

    await expect(fs.access(path.join(restoreDir, 'credentials.enc'))).rejects.toThrow();

    for (const transient of ['.health-check', 'oauth_states.lock', 'allScheduledMessages.json.tmp.123.456']) {
      await expect(fs.access(path.join(restoreDir, transient))).rejects.toThrow();
    }
    await expect(fs.access(path.join(restoreDir, 'backups'))).rejects.toThrow();

    const archive = await decryptBackupFile(backupPath, ENCRYPTION_KEY);
    expect(archive.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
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
async function writeLegacyArchive(backupDir: string, files: Record<string, string>): Promise<void> {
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

describe('CLI restore permissions', () => {
  it('makes entries an older archive packed world-readable owner-only', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, {
      'sessions.json': '{"session":"marker-legacy"}',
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

    await expect(fs.readFile(path.join(restoreDir, 'sessions.json'), 'utf-8')).resolves.toContain(
      'marker-legacy'
    );
    expect(await modeOf('sessions.json')).toBe(0o600);
    expect(await modeOf('security-logs')).toBe(0o700);
    expect(await modeOf('security-logs/app.log')).toBe(0o600);

    await expect(fs.readFile(unrelatedPath, 'utf-8')).resolves.toBe('marker-unrelated');
    expect(await modeOf('labels_user.json')).toBe(0o640);
  });

  it('keeps the live file and no temp file when the cross-device copy fails', async () => {
    const backupDir = path.join(workDir, 'backups');
    await writeLegacyArchive(backupDir, { 'sessions.json': '{"session":"marker-archive"}' });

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

    await expect(fs.readFile(path.join(restoreDir, 'sessions.json'), 'utf-8')).resolves.toContain('marker-sessions');
    const archive = await decryptBackupFile(backupPath, ENCRYPTION_KEY);
    expect(archive.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
  });
});
