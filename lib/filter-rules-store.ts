import { readStorage, writeStorage, withStorageLock } from '@/lib/storage';
import type { AutoSortRule } from '@/lib/types';

const RULES_STORAGE_KEY = 'filter-rules';

type RulesByAccount = Record<string, AutoSortRule[]>;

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
  const allRules = await readStorage<RulesByAccount>(RULES_STORAGE_KEY, {});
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
  update: (rules: AutoSortRule[]) => { rules: AutoSortRule[]; result: T } | null,
): Promise<T | null> {
  return withStorageLock(RULES_STORAGE_KEY, async () => {
    const rules = await readStorage<RulesByAccount>(RULES_STORAGE_KEY, {});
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
