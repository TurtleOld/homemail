import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { decryptData } from './storage-crypto';
import { replaceContactsIndex } from './contacts-index';
import { logger } from './logger';

type Db = Database.Database;

const MIGRATION_MARKER_KEY = 'legacy-json-migrated';
const IMPORT_RECORD_PREFIX = 'legacy-json-imported:';
const LEGACY_BACKUP_DIR_NAME = 'legacy-json-backup';
const STORAGE_KEY_RE = /^[a-zA-Z0-9_\-:@.+]{1,256}$/;

const SLOT_FILES = new Set([
  'filter-rules',
  'filter-jobs',
  'filters',
  'allScheduledMessages',
  'autoSortProcessedMessages',
  'pushSentMessages_v2',
  'pushInFlightMessages_v2',
]);

const ACCOUNT_SLOT_PREFIXES = [
  'autoSortProcessedMessages',
  'autoSortOverflowEvents',
  'subscriptionsProcessed',
  'contactGroups',
  'messageLabels',
  'emailTemplates',
  'subscriptions',
  'jmapState',
  'contacts',
  'labels',
  'hotkeys',
];

const LEGACY_ENCRYPTED_FILES: Record<string, string> = {
  'oauth_tokens.enc': 'oauth-tokens',
  'oauth_states.enc': 'oauth-states',
};

interface SlotItem {
  kind: 'slot';
  key: string;
  encrypted: boolean;
  sourcePath: string;
  valueText: string;
  parsed: unknown;
}

interface SettingsItem {
  kind: 'settings';
  sourcePath: string;
  settings: Record<string, unknown>;
}

interface SessionRecord {
  sessionId: string;
  accountId: string;
  email: string;
  expiresAt: number;
  cookieValue: string;
}

interface SessionsItem {
  kind: 'sessions';
  sourcePath: string;
  sessions: Record<string, SessionRecord>;
}

type MigrationItem = SlotItem | SettingsItem | SessionsItem;

interface DiscoveredFile {
  sourcePath: string;
}

function isValidSlotKey(key: string): boolean {
  return STORAGE_KEY_RE.test(key) && !key.includes('..');
}

/**
 * Map a legacy storage filename back to its storage key.
 *
 * Args:
 *   filename: File name at the root of DATA_DIR.
 *
 * Returns:
 *   The storage key and whether the slot is encrypted, or null when the file
 *   is not a structured slot the new store owns.
 */
function classifyJsonFilename(filename: string): { key: string; encrypted: boolean } | null {
  if (filename === 'oauth-states.json') {
    return { key: 'oauth-states', encrypted: true };
  }

  if (!filename.endsWith('.json')) {
    return null;
  }

  const base = filename.slice(0, -'.json'.length);
  if (base.length === 0) {
    return null;
  }

  if (SLOT_FILES.has(base)) {
    return { key: base, encrypted: false };
  }

  for (const prefix of ACCOUNT_SLOT_PREFIXES) {
    const marker = `${prefix}_`;
    if (base.startsWith(marker)) {
      const key = `${prefix}:${base.slice(marker.length)}`;
      return isValidSlotKey(key) ? { key, encrypted: false } : null;
    }
  }

  return isValidSlotKey(base) ? { key: base, encrypted: false } : null;
}

function classifyFilename(
  filename: string,
): { kind: 'skip' } | { kind: 'lock' } | { kind: 'settings' } | { kind: 'sessions' } | { kind: 'slot'; key: string; encrypted: boolean } {
  if (filename === '.settings.json') {
    return { kind: 'settings' };
  }
  if (filename === 'sessions.json') {
    return { kind: 'sessions' };
  }
  if (filename.endsWith('.lock')) {
    return { kind: 'lock' };
  }
  if (filename in LEGACY_ENCRYPTED_FILES) {
    return { kind: 'slot', key: LEGACY_ENCRYPTED_FILES[filename]!, encrypted: true };
  }
  const slot = classifyJsonFilename(filename);
  return slot ? { kind: 'slot', ...slot } : { kind: 'skip' };
}

async function listDataDirFiles(dataDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dataDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readTextFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    logger.error(`[storage] Failed to read legacy file ${path.basename(filePath)}`, code);
    return null;
  }
}

function parseJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function hasExpectedSlotShape(key: string, parsed: unknown): boolean {
  if (key === 'filter-jobs') {
    return Array.isArray(parsed);
  }
  if (key === 'filter-rules' || key === 'filters' || key === 'allScheduledMessages') {
    return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed);
  }
  return true;
}

async function parseSlotFile(
  file: DiscoveredFile,
  key: string,
  encrypted: boolean,
): Promise<SlotItem | null> {
  const text = await readTextFile(file.sourcePath);
  if (text === null) return null;

  if (encrypted) {
    const trimmed = text.trim();
    const decrypted = decryptData(trimmed);
    if (!decrypted) {
      logger.warn(`[storage] Skipping legacy file ${path.basename(file.sourcePath)}: cannot decrypt`);
      return null;
    }
    const parsed = parseJson(decrypted);
    if (parsed === undefined || !hasExpectedSlotShape(key, parsed)) {
      logger.warn(`[storage] Skipping legacy file ${path.basename(file.sourcePath)}: invalid JSON`);
      return null;
    }
    return { kind: 'slot', key, encrypted: true, sourcePath: file.sourcePath, valueText: trimmed, parsed };
  }

  const parsed = parseJson(text);
  if (parsed === undefined || !hasExpectedSlotShape(key, parsed)) {
    logger.warn(`[storage] Skipping legacy file ${path.basename(file.sourcePath)}: invalid JSON`);
    return null;
  }
  return {
    kind: 'slot',
    key,
    encrypted: false,
    sourcePath: file.sourcePath,
    valueText: JSON.stringify(parsed),
    parsed,
  };
}

async function parseSettingsFile(file: DiscoveredFile): Promise<SettingsItem | null> {
  const text = await readTextFile(file.sourcePath);
  if (text === null) return null;
  const trimmed = text.trim();
  if (!trimmed) {
    return { kind: 'settings', sourcePath: file.sourcePath, settings: {} };
  }
  const parsed = parseJson(trimmed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    logger.warn(`[storage] Skipping legacy file ${path.basename(file.sourcePath)}: invalid settings`);
    return null;
  }
  const settings: Record<string, unknown> = {};
  for (const [accountId, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      settings[accountId] = value;
    }
  }
  return { kind: 'settings', sourcePath: file.sourcePath, settings };
}

async function parseSessionsFile(file: DiscoveredFile): Promise<SessionsItem | null> {
  const text = await readTextFile(file.sourcePath);
  if (text === null) return null;
  const parsed = parseJson(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    logger.warn(`[storage] Skipping legacy file ${path.basename(file.sourcePath)}: invalid sessions`);
    return null;
  }

  const sessions: Record<string, SessionRecord> = {};
  for (const [key, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Partial<SessionRecord>;
    if (
      typeof record.accountId !== 'string' ||
      typeof record.email !== 'string' ||
      typeof record.expiresAt !== 'number' ||
      typeof record.cookieValue !== 'string'
    ) {
      continue;
    }
    const sessionId = typeof record.sessionId === 'string' && record.sessionId ? record.sessionId : key;
    sessions[sessionId] = {
      sessionId,
      accountId: record.accountId,
      email: record.email,
      expiresAt: record.expiresAt,
      cookieValue: record.cookieValue,
    };
  }
  return { kind: 'sessions', sourcePath: file.sourcePath, sessions };
}

async function parseFile(
  file: DiscoveredFile,
  classification: Exclude<ReturnType<typeof classifyFilename>, { kind: 'skip' | 'lock' }>,
): Promise<MigrationItem | null> {
  switch (classification.kind) {
    case 'settings':
      return parseSettingsFile(file);
    case 'sessions':
      return parseSessionsFile(file);
    case 'slot':
      return parseSlotFile(file, classification.key, classification.encrypted);
  }
}

function legacyCwdFiles(dataDir: string): Array<{ sourcePath: string; kind: 'settings' | 'slot'; key?: string }> {
  const cwd = process.cwd();
  const candidates: Array<{ sourcePath: string; kind: 'settings' | 'slot'; key?: string }> = [];

  const legacySettings = path.join(cwd, '.settings.json');
  if (path.resolve(legacySettings) !== path.resolve(dataDir, '.settings.json')) {
    candidates.push({ sourcePath: legacySettings, kind: 'settings' });
  }

  const legacyDataDir = path.join(cwd, 'data');
  const legacySlots: Array<[string, string]> = [
    ['filter-rules.json', 'filter-rules'],
    ['filter-jobs.json', 'filter-jobs'],
    ['filters.json', 'filters'],
  ];
  for (const [filename, key] of legacySlots) {
    const sourcePath = path.join(legacyDataDir, filename);
    if (path.resolve(sourcePath) !== path.resolve(dataDir, filename)) {
      candidates.push({ sourcePath, kind: 'slot', key });
    }
  }

  return candidates;
}

function slotExists(db: Db, key: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM storage_slots WHERE key = ?').get(key));
}

function settingsExist(db: Db): boolean {
  return Boolean(db.prepare('SELECT 1 FROM account_settings LIMIT 1').get());
}

function importRecordKey(sourcePath: string): string {
  return `${IMPORT_RECORD_PREFIX}${path.resolve(sourcePath)}`;
}

function hasImportRecord(db: Db, sourcePath: string): boolean {
  return Boolean(
    db.prepare('SELECT 1 FROM meta WHERE key = ?').get(importRecordKey(sourcePath)),
  );
}

function applyMigrationInTransaction(
  db: Db,
  items: MigrationItem[],
  handledSourcePaths: string[],
): void {
  const selectImportRecord = db.prepare('SELECT 1 FROM meta WHERE key = ?');
  const itemsToApply = items.filter(
    (item) => !selectImportRecord.get(importRecordKey(item.sourcePath)),
  );

  const upsertSlot = db.prepare(
    `INSERT INTO storage_slots (key, value, encrypted, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       encrypted = excluded.encrypted,
       updated_at = excluded.updated_at`,
  );
  const upsertSettings = db.prepare(
    `INSERT INTO account_settings (account_id, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  );
  const upsertSession = db.prepare(
    `INSERT INTO sessions (session_id, account_id, email, expires_at, cookie_value)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       account_id = excluded.account_id,
       email = excluded.email,
       expires_at = excluded.expires_at,
       cookie_value = excluded.cookie_value`,
  );

  const now = Date.now();
  for (const item of itemsToApply) {
    if (item.kind === 'slot') {
      upsertSlot.run(item.key, item.valueText, item.encrypted ? 1 : 0, now);
      if (item.key.startsWith('contacts:')) {
        replaceContactsIndex(db, item.key.slice('contacts:'.length), item.parsed);
      }
    } else if (item.kind === 'settings') {
      for (const [accountId, settings] of Object.entries(item.settings)) {
        upsertSettings.run(accountId, JSON.stringify(settings), now);
      }
    } else {
      for (const session of Object.values(item.sessions)) {
        upsertSession.run(
          session.sessionId,
          session.accountId,
          session.email,
          session.expiresAt,
          session.cookieValue,
        );
      }
    }
  }

  verifyMigration(db, itemsToApply);

  const recordImport = db.prepare(
    'INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)',
  );
  const recordedAt = new Date().toISOString();
  for (const sourcePath of handledSourcePaths) {
    recordImport.run(importRecordKey(sourcePath), recordedAt);
  }
}

function verifyMigration(db: Db, items: MigrationItem[]): void {
  const selectSlot = db.prepare('SELECT value, encrypted FROM storage_slots WHERE key = ?');
  const selectSetting = db.prepare('SELECT value FROM account_settings WHERE account_id = ?');
  const selectSession = db.prepare(
    'SELECT session_id, account_id, email, expires_at, cookie_value FROM sessions WHERE session_id = ?',
  );

  for (const item of items) {
    if (item.kind === 'slot') {
      const row = selectSlot.get(item.key) as { value: string; encrypted: number } | undefined;
      if (!row || Boolean(row.encrypted) !== item.encrypted) {
        throw new Error(`Legacy migration verification failed for slot ${item.key}`);
      }
      const parsed = item.encrypted
        ? parseJson(decryptData(row.value) ?? '')
        : parseJson(row.value);
      if (!isDeepStrictEqual(parsed, item.parsed)) {
        throw new Error(`Legacy migration verification failed for slot ${item.key}`);
      }
    } else if (item.kind === 'settings') {
      for (const [accountId, settings] of Object.entries(item.settings)) {
        const row = selectSetting.get(accountId) as { value: string } | undefined;
        const parsed = row ? parseJson(row.value) : undefined;
        if (!isDeepStrictEqual(parsed, settings)) {
          throw new Error(`Legacy migration verification failed for settings ${accountId}`);
        }
      }
    } else {
      for (const session of Object.values(item.sessions)) {
        const row = selectSession.get(session.sessionId) as
          | {
              session_id: string;
              account_id: string;
              email: string;
              expires_at: number;
              cookie_value: string;
            }
          | undefined;
        if (
          !row ||
          row.account_id !== session.accountId ||
          row.email !== session.email ||
          row.expires_at !== session.expiresAt ||
          row.cookie_value !== session.cookieValue
        ) {
          throw new Error(`Legacy migration verification failed for session ${session.sessionId}`);
        }
      }
    }
  }
}

function uniqueDestination(legacyDir: string, filename: string, used: Set<string>): string {
  let candidate = path.join(legacyDir, filename);
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  const parsed = path.parse(filename);
  let counter = 1;
  do {
    candidate = path.join(legacyDir, `${parsed.name}-${counter}${parsed.ext}`);
    counter += 1;
  } while (used.has(candidate));
  used.add(candidate);
  return candidate;
}

async function moveFilesToLegacyBackup(dataDir: string, files: string[]): Promise<boolean> {
  if (files.length === 0) return true;
  const legacyDir = path.join(dataDir, LEGACY_BACKUP_DIR_NAME);
  try {
    await fs.mkdir(legacyDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    logger.error('[storage] Failed to create legacy JSON backup directory', error);
    return false;
  }

  const used = new Set<string>();
  let allMoved = true;
  for (const source of files) {
    const destination = uniqueDestination(legacyDir, path.basename(source), used);
    try {
      await fs.rename(source, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
        logger.error(
          `[storage] Failed to move legacy file ${path.basename(source)} into ${LEGACY_BACKUP_DIR_NAME}`,
          error,
        );
        allMoved = false;
        continue;
      }
      try {
        await fs.copyFile(source, destination);
        await fs.chmod(destination, 0o600);
        await fs.unlink(source);
      } catch (copyError) {
        logger.error(
          `[storage] Failed to copy legacy file ${path.basename(source)} into ${LEGACY_BACKUP_DIR_NAME}`,
          copyError,
        );
        allMoved = false;
      }
    }
  }
  return allMoved;
}

/**
 * Import legacy JSON files from DATA_DIR into the SQLite database once.
 *
 * Each recognized file is parsed and imported in one transaction, the stored
 * rows are compared with the source before commit, and only then are the
 * originals moved into `data/legacy-json-backup/`. A corrupt or undecryptable
 * file is left where it is instead of being discarded. Running the migration
 * again after it completed is a no-op.
 *
 * Args:
 *   db: Open database connection with the schema already created.
 *   dataDir: Directory holding the legacy JSON files.
 *   options: Set `includeLegacyCwd` to false when importing an extracted archive
 *     and the process working directory must not contribute files.
 *
 * Returns:
 *   True when at least one file was imported.
 */
export async function migrateLegacyJsonData(
  db: Db,
  dataDir: string,
  options: { includeLegacyCwd?: boolean } = {},
): Promise<boolean> {
  const marker = db
    .prepare('SELECT 1 FROM meta WHERE key = ?')
    .get(MIGRATION_MARKER_KEY);
  if (marker) {
    return false;
  }

  const dataDirFiles = await listDataDirFiles(dataDir);
  const items: MigrationItem[] = [];
  const handledSourcePaths: string[] = [];
  const handledSources = new Set<string>();
  const moveFiles: string[] = [];
  const importedKeys = new Set<string>();
  let previouslyImported = 0;

  const trackSource = (sourcePath: string): void => {
    const resolved = path.resolve(sourcePath);
    if (!handledSources.has(resolved)) {
      handledSources.add(resolved);
      handledSourcePaths.push(sourcePath);
    }
  };

  for (const filename of dataDirFiles) {
    const classification = classifyFilename(filename);
    if (classification.kind === 'skip') {
      continue;
    }
    const sourcePath = path.join(dataDir, filename);
    if (classification.kind === 'lock') {
      moveFiles.push(sourcePath);
      continue;
    }
    if (hasImportRecord(db, sourcePath)) {
      // Import committed before, but the file could not be moved yet: do not
      // upsert it over data written since, only finish the move.
      previouslyImported += 1;
      moveFiles.push(sourcePath);
      continue;
    }

    const item = await parseFile({ sourcePath }, classification);
    if (!item) {
      continue;
    }

    if (item.kind === 'slot' && importedKeys.has(item.key)) {
      trackSource(sourcePath);
      moveFiles.push(sourcePath);
      continue;
    }
    if (item.kind === 'slot') {
      importedKeys.add(item.key);
    }
    items.push(item);
    trackSource(sourcePath);
    moveFiles.push(sourcePath);
  }

  const legacySources = options.includeLegacyCwd === false ? [] : legacyCwdFiles(dataDir);
  for (const legacy of legacySources) {
    if (!(await fileExists(legacy.sourcePath))) {
      continue;
    }
    if (hasImportRecord(db, legacy.sourcePath)) {
      continue;
    }
    if (legacy.kind === 'settings' && (settingsExist(db) || items.some((item) => item.kind === 'settings'))) {
      continue;
    }
    if (legacy.kind === 'slot' && legacy.key) {
      if (slotExists(db, legacy.key) || importedKeys.has(legacy.key)) {
        continue;
      }
      const item = await parseSlotFile({ sourcePath: legacy.sourcePath }, legacy.key, false);
      if (item) {
        importedKeys.add(legacy.key);
        items.push(item);
        trackSource(legacy.sourcePath);
      }
      continue;
    }
    if (legacy.kind === 'settings') {
      const item = await parseSettingsFile({ sourcePath: legacy.sourcePath });
      if (item) {
        items.push(item);
        trackSource(legacy.sourcePath);
      }
    }
  }

  if (items.length > 0 || handledSourcePaths.length > 0) {
    // The callback must stay synchronous: better-sqlite3 does not await a
    // Promise returned from a transaction function, so verification errors
    // would commit the import instead of rolling it back.
    db.transaction(() => {
      applyMigrationInTransaction(db, items, handledSourcePaths);
    }).immediate();
  }

  const moved = await moveFilesToLegacyBackup(dataDir, moveFiles);
  const importedSomething = items.length > 0 || previouslyImported > 0 || handledSourcePaths.length > 0;
  if (importedSomething && moved) {
    db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(MIGRATION_MARKER_KEY, new Date().toISOString());
  }

  return items.length > 0;
}
