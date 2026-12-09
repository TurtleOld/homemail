import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { readStorage, writeStorage, withStorageLock, StorageReadError } from '@/lib/storage';
import type { AutoSortRule } from '@/lib/types';

/**
 * Same on-disk name the pre-#100 code used, so installs that keep DATA_DIR at
 * the default `./data` need no migration at all — and existing backups that
 * already list `filter-rules.json` keep working.
 */
const RULES_STORAGE_KEY = 'filter-rules';

/**
 * Location every pre-#100 consumer read from, regardless of DATA_DIR. Rules are
 * migrated from here on first read when DATA_DIR points somewhere else.
 */
const LEGACY_RULES_FILE = path.join(process.cwd(), 'data', 'filter-rules.json');

type RulesByAccount = Record<string, AutoSortRule[]>;

/**
 * Read the legacy `data/filter-rules.json` file, if present.
 *
 * Returns:
 *   Rules grouped by account id; an empty object when the file is missing,
 *   unreadable, or not shaped like the legacy format.
 */
async function readLegacyRules(): Promise<RulesByAccount> {
  try {
    const data = await readFile(LEGACY_RULES_FILE, 'utf-8');
    const parsed: unknown = JSON.parse(data);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }

    const legacy: RulesByAccount = {};
    for (const [accountId, rules] of Object.entries(parsed)) {
      if (Array.isArray(rules)) {
        legacy[accountId] = rules as AutoSortRule[];
      }
    }
    return legacy;
  } catch {
    return {};
  }
}

/**
 * Read the shared rules slot.
 *
 * An `ENOTDIR` read means DATA_DIR is not a directory, so the slot cannot
 * exist and only the legacy file can hold rules. Other read failures (corrupt
 * JSON, permissions) propagate: falling back would let the next save replace a
 * slot this process never read.
 *
 * Returns:
 *   Rules grouped by account id.
 */
async function readStoredRules(): Promise<RulesByAccount> {
  try {
    return await readStorage<RulesByAccount>(RULES_STORAGE_KEY, {});
  } catch (error) {
    if (!(error instanceof StorageReadError) || error.code !== 'ENOTDIR') throw error;
    return {};
  }
}

/**
 * Load the stored rules and merge in the accounts that live only in the legacy
 * file.
 *
 * Accounts already present in the storage slot win: a user who deleted all
 * their rules has an explicit empty array there, and must not have the old
 * file resurrect them.
 *
 * Returns:
 *   Merged rules, plus the accounts that were taken from the legacy file.
 */
async function readRulesWithLegacy(): Promise<{
  rules: RulesByAccount;
  migrated: RulesByAccount;
}> {
  const rules = await readStoredRules();
  const legacy = await readLegacyRules();
  const migrated: RulesByAccount = {};

  for (const [accountId, legacyRules] of Object.entries(legacy)) {
    if (Object.prototype.hasOwnProperty.call(rules, accountId)) continue;
    rules[accountId] = legacyRules;
    migrated[accountId] = legacyRules;
  }

  return { rules, migrated };
}

/**
 * Load every account's rules, persisting the accounts that still live only in
 * the legacy file.
 *
 * Returns:
 *   Rules grouped by account id.
 */
async function loadAllRules(): Promise<RulesByAccount> {
  const { rules, migrated } = await readRulesWithLegacy();
  if (Object.keys(migrated).length === 0) {
    return rules;
  }

  try {
    // The migration is a write, so it runs under the same lock as every save
    // and re-reads the slot inside it: rules stored since the read above must
    // not be replaced by the legacy copy.
    return await withStorageLock(RULES_STORAGE_KEY, async () => {
      const latest = await readStoredRules();
      for (const [accountId, legacyRules] of Object.entries(migrated)) {
        if (Object.prototype.hasOwnProperty.call(latest, accountId)) continue;
        latest[accountId] = legacyRules;
      }
      await writeStorage(RULES_STORAGE_KEY, latest);
      return latest;
    });
  } catch {
    // The copy is best effort: callers still get the legacy rules from memory,
    // and the next read retries. Failing the read here would break rule loading
    // on an install whose DATA_DIR is not writable, which worked before rules
    // moved into the storage slot.
    return rules;
  }
}

/**
 * Load auto-sort rules for one account.
 *
 * Args:
 *   accountId: Mailbox account id.
 *
 * Returns:
 *   The account's rules, or an empty array when none are stored.
 */
export async function loadRules(accountId: string): Promise<AutoSortRule[]> {
  const allRules = await loadAllRules();
  return allRules[accountId] ?? [];
}

/**
 * Change one account's rules in one locked read-modify-write cycle.
 *
 * Args:
 *   accountId: Mailbox account id.
 *   update: Receives the account's stored rules and returns the new list to
 *     write, or null to leave the account untouched.
 *
 * Returns:
 *   Whatever `update` put in `result`, or null when it declined.
 */
export async function updateRules<T>(
  accountId: string,
  update: (rules: AutoSortRule[]) => { rules: AutoSortRule[]; result: T } | null
): Promise<T | null> {
  return withStorageLock(RULES_STORAGE_KEY, async () => {
    const { rules } = await readRulesWithLegacy();
    const outcome = update(rules[accountId] ?? []);
    if (!outcome) {
      return null;
    }

    rules[accountId] = outcome.rules;
    await writeStorage(RULES_STORAGE_KEY, rules);
    return outcome.result;
  });
}

/**
 * Persist auto-sort rules for one account without touching other accounts.
 *
 * Args:
 *   accountId: Mailbox account id.
 *   rules: Complete rule list for the account.
 */
export async function saveRules(accountId: string, rules: AutoSortRule[]): Promise<void> {
  await updateRules(accountId, () => ({ rules, result: undefined }));
}
