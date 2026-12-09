import { promises as fs } from 'fs';
import path from 'path';
import { logger } from '@/lib/logger';
import { withMigrationDefaults } from '@/lib/settings-defaults';
import { atomicWriteFile, fileVersion, withStorageLock, writtenFileVersion, StorageReadError } from '@/lib/storage';

const DATA_DIR =
  process.env.DATA_DIR || (process.env.NODE_ENV === 'production' ? '/app/data' : path.join(process.cwd(), 'data'));
const SETTINGS_FILE = path.join(DATA_DIR, '.settings.json');

/**
 * Location the store read before its dev default was aligned with
 * lib/storage: the process working directory instead of `<DATA_DIR>`.
 */
const LEGACY_SETTINGS_FILE = path.join(process.cwd(), '.settings.json');

/** Lock key serializing every .settings.json read-modify-write cycle. */
const SETTINGS_LOCK_KEY = 'settings';

const settingsStore = new Map<string, any>();
let loaded = false;
let settingsCacheVersion = '';
let settingsLoad: { version: string; promise: Promise<void> } | null = null;
let writeQueue: Promise<void> = Promise.resolve();

/**
 * Run a settings write after every earlier write has settled.
 *
 * Snapshotting and updating the cache must be part of the same queued task;
 * otherwise two concurrent saves can both snapshot the old map and the last
 * write silently drops the other account.
 *
 * A failed task is removed from the queue so later saves still run.
 */
function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(task);
  writeQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

/**
 * Read every account's settings from disk.
 *
 * Returns:
 *   Settings keyed by account id; empty when the file does not exist yet.
 *
 * Raises:
 *   StorageReadError: The file exists but cannot be read or parsed. Returning
 *     an empty map here would make the next save drop every other account.
 */
async function readSettingsFile(): Promise<Map<string, any>> {
  const settings = new Map<string, any>();

  let data: string;
  try {
    data = await fs.readFile(SETTINGS_FILE, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return settings;
    logger.error('Failed to load settings:', code);
    throw new StorageReadError(SETTINGS_LOCK_KEY, code);
  }

  const trimmed = data.trim();
  if (!trimmed) return settings;

  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, any>;
  } catch {
    logger.error('Failed to load settings:', 'INVALID_JSON');
    throw new StorageReadError(SETTINGS_LOCK_KEY, 'INVALID_JSON');
  }

  for (const [accountId, accountSettings] of Object.entries(parsed)) {
    settings.set(accountId, accountSettings);
  }
  return settings;
}

/**
 * Read the settings file at the pre-alignment location.
 *
 * Returns:
 *   Raw file contents, or null when the file does not exist.
 *
 * Raises:
 *   StorageReadError: The file exists but cannot be read. Copying nothing over
 *     it would leave the data behind an unreadable file invisible to the app.
 */
async function readLegacySettingsFile(): Promise<string | null> {
  try {
    return await fs.readFile(LEGACY_SETTINGS_FILE, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    logger.error('Failed to read legacy settings:', code);
    throw new StorageReadError('legacy-settings', code);
  }
}

/**
 * Copy a settings file left at the pre-alignment location into DATA_DIR.
 *
 * Returns without taking the lock when both paths are the same file or the
 * canonical file already exists; the check is repeated inside the lock, so two
 * workers starting together cannot move the same file twice or overwrite a
 * newer file written meanwhile.
 */
async function migrateLegacySettingsFile(): Promise<void> {
  if (path.resolve(LEGACY_SETTINGS_FILE) === path.resolve(SETTINGS_FILE)) {
    return;
  }

  if ((await fileVersion(SETTINGS_FILE)) !== '') {
    return;
  }

  const legacy = await readLegacySettingsFile();
  if (legacy === null) {
    return;
  }

  await withStorageLock(SETTINGS_LOCK_KEY, async () => {
    if ((await fileVersion(SETTINGS_FILE)) !== '') {
      return;
    }
    await atomicWriteFile(SETTINGS_FILE, legacy);
  });
}

/**
 * Replace the cache with settings read from disk.
 *
 * Args:
 *   settings: Settings keyed by account id.
 *   version: File version the settings were read at.
 */
function adoptSettings(settings: Map<string, any>, version: string): void {
  settingsStore.clear();
  for (const [accountId, accountSettings] of settings) {
    settingsStore.set(accountId, withMigrationDefaults(accountSettings));
  }
  settingsCacheVersion = version;
  loaded = true;
}

/**
 * Fill the cache from disk.
 *
 * Args:
 *   version: File version observed before the read.
 */
async function loadSettings(version: string): Promise<void> {
  adoptSettings(await readSettingsFile(), version);
}

/**
 * Make sure the cache matches the settings file on disk.
 *
 * The version check is what lets a worker see a language change or any other
 * settings edit made by a different process without a restart.
 */
async function ensureLoaded(): Promise<void> {
  let version = await fileVersion(SETTINGS_FILE);
  if (version === '') {
    // No canonical file yet: an install that predates the data-directory
    // alignment may still keep its settings at the old path.
    await migrateLegacySettingsFile();
    version = await fileVersion(SETTINGS_FILE);
  }

  if (loaded && version === settingsCacheVersion) {
    return;
  }

  // Callers that observed the same version share one read; a caller that saw a
  // newer file starts its own. A failed read is not remembered, so the next
  // call retries instead of failing until the process restarts.
  if (settingsLoad?.version !== version) {
    const promise = loadSettings(version).finally(() => {
      if (settingsLoad?.promise === promise) {
        settingsLoad = null;
      }
    });
    settingsLoad = { version, promise };
  }

  await settingsLoad.promise;
}

/**
 * Rewrite one account's settings on disk and adopt the merged result.
 *
 * The file is re-read inside the lock: another worker may have saved a
 * different account since this process loaded, and writing the cached map
 * would drop it.
 *
 * Args:
 *   accountId: Account whose settings change.
 *   update: Receives the account's current settings and returns the new ones.
 *
 * Returns:
 *   The settings that were written.
 *
 * Raises:
 *   StorageReadError: The file exists but cannot be read or parsed.
 */
async function mutateAccountSettings(
  accountId: string,
  update: (current: Record<string, any>) => Record<string, any>
): Promise<Record<string, any>> {
  const { updated, merged, version } = await withStorageLock(SETTINGS_LOCK_KEY, async () => {
    const onDisk = await readSettingsFile();
    const next = update(withMigrationDefaults(onDisk.get(accountId)));
    onDisk.set(accountId, next);
    await atomicWriteFile(SETTINGS_FILE, JSON.stringify(Object.fromEntries(onDisk), null, 2));
    return { updated: next, merged: onDisk, version: await writtenFileVersion(SETTINGS_FILE) };
  });

  if (version === '') {
    // Written, but the file cannot be inspected: drop the cache so the next
    // read reloads instead of trusting a version it cannot verify.
    settingsStore.clear();
    settingsCacheVersion = '';
    loaded = false;
  } else {
    adoptSettings(merged, version);
  }

  return updated;
}

export async function getAccountSettings(accountId: string) {
  await ensureLoaded();
  return withMigrationDefaults(settingsStore.get(accountId));
}

/**
 * Save one account's settings.
 *
 * The cache is updated only after the new snapshot is on disk, so a failed
 * write cannot make a later read return values that were never persisted.
 */
export async function setAccountSettings(accountId: string, settings: Record<string, any>) {
  await ensureLoaded();
  await enqueueWrite(() => mutateAccountSettings(accountId, () => settings));
}

/**
 * Change one account's settings from their current value.
 *
 * Read and write happen inside one queued, locked transaction, so two
 * concurrent updates of the same account cannot silently drop each other's
 * fields and the value passed to `update` is the one already on disk.
 *
 * Args:
 *   accountId: Account whose settings change.
 *   update: Receives the account's current settings and returns the new ones.
 *
 * Returns:
 *   The settings that were written.
 */
export async function updateAccountSettings(
  accountId: string,
  update: (current: Record<string, any>) => Record<string, any>
): Promise<Record<string, any>> {
  await ensureLoaded();
  return enqueueWrite(() => mutateAccountSettings(accountId, update));
}

/**
 * Reads only the active accent color a member picked in Appearance settings
 * (customTheme.colors.primary), falling back to DEFAULT_ACCENT_HEX when the
 * member never customized their theme. Used to seed new label/contact-group
 * colors so they match the member's chosen accent instead of a fixed value.
 */
export async function getAccountAccentColor(accountId: string): Promise<string> {
  const { DEFAULT_ACCENT_HEX } = await import('@/lib/theme-colors');
  const settings = await getAccountSettings(accountId);
  return settings.customTheme?.colors?.primary || DEFAULT_ACCENT_HEX;
}
