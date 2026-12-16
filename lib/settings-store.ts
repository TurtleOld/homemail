import { logger } from '@/lib/logger';
import { withMigrationDefaults } from '@/lib/settings-defaults';
import { StorageReadError } from '@/lib/storage';
import { runStorageRead, runStorageWrite } from '@/lib/database';

const SETTINGS_KEY = 'settings';

function parseStoredSettings(value: string): Record<string, any> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, any>;
  } catch {
    logger.error('Failed to load settings:', 'INVALID_JSON');
    throw new StorageReadError(SETTINGS_KEY, 'INVALID_JSON');
  }
}

function readAccountSettingsRow(accountId: string): Promise<Record<string, any> | null> {
  return runStorageRead((db) => {
    const row = db
      .prepare('SELECT value FROM account_settings WHERE account_id = ?')
      .get(accountId) as { value: string } | undefined;
    return row ? parseStoredSettings(row.value) : null;
  });
}

/**
 * Read one account's settings.
 *
 * Args:
 *   accountId: Account whose settings are loaded.
 *
 * Returns:
 *   The stored settings with defaults filled in for missing fields.
 */
export async function getAccountSettings(accountId: string) {
  const stored = await readAccountSettingsRow(accountId);
  return withMigrationDefaults(stored ?? {});
}

/**
 * Replace one account's settings.
 *
 * Args:
 *   accountId: Account whose settings are written.
 *   settings: Complete settings object to persist.
 */
export async function setAccountSettings(accountId: string, settings: Record<string, any>) {
  await runStorageWrite((db) => {
    const existing = db
      .prepare('SELECT value FROM account_settings WHERE account_id = ?')
      .get(accountId) as { value: string } | undefined;
    if (existing) {
      // Refuse to replace settings this process could not decode: a corrupt row
      // is still recoverable evidence, and overwriting it silently loses it.
      parseStoredSettings(existing.value);
    }
    db.prepare(
      `INSERT INTO account_settings (account_id, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
    ).run(accountId, JSON.stringify(settings), Date.now());
  });
}

/**
 * Change one account's settings from their current value.
 *
 * Read and write run in one transaction, so two concurrent updates of the
 * same account cannot silently drop each other's fields and the value passed
 * to `update` is the one already stored.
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
  update: (current: Record<string, any>) => Record<string, any>,
): Promise<Record<string, any>> {
  return runStorageWrite((db) => {
    const row = db
      .prepare('SELECT value FROM account_settings WHERE account_id = ?')
      .get(accountId) as { value: string } | undefined;
    const current = row ? parseStoredSettings(row.value) : {};
    const next = update(withMigrationDefaults(current));

    db.prepare(
      `INSERT INTO account_settings (account_id, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
    ).run(accountId, JSON.stringify(next), Date.now());
    return next;
  });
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
