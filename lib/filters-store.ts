import { readStorage, withStorageLock, writeStorage } from '@/lib/storage';
import type { SavedFilter } from '@/lib/types';

const FILTERS_STORAGE_KEY = 'filters';

type FiltersByAccount = Record<string, SavedFilter[]>;

/**
 * Load saved filters for one account.
 *
 * Args:
 *   accountId: Account whose filters are loaded.
 *
 * Returns:
 *   The account's saved filters, or an empty list when none exist.
 */
export async function loadFilters(accountId: string): Promise<SavedFilter[]> {
  const allFilters = await readStorage<FiltersByAccount>(FILTERS_STORAGE_KEY, {});
  return allFilters[accountId] || [];
}

/**
 * Change one account's saved filters in one locked read-modify-write cycle.
 *
 * The slot holds every account's filters, so a stale copy written back would
 * drop the filters another request or worker added in the meantime.
 *
 * Args:
 *   accountId: Account whose filters change.
 *   mutate: Receives the account's filters and returns a result, or returns
 *     undefined to leave the slot untouched.
 *
 * Returns:
 *   The mutator's result, or undefined when the slot was left untouched.
 */
export async function updateFilters<T>(
  accountId: string,
  mutate: (filters: SavedFilter[]) => T | undefined,
): Promise<T | undefined> {
  return withStorageLock(FILTERS_STORAGE_KEY, async () => {
    const allFilters = await readStorage<FiltersByAccount>(FILTERS_STORAGE_KEY, {});
    const filters = allFilters[accountId] || [];

    const result = mutate(filters);
    if (result === undefined) {
      return undefined;
    }

    allFilters[accountId] = filters;
    await writeStorage(FILTERS_STORAGE_KEY, allFilters);
    return result;
  });
}

/**
 * Persist saved filters for one account without touching other accounts.
 *
 * Args:
 *   accountId: Account whose filters are replaced.
 *   filters: Complete filter list for the account.
 */
export async function saveFilters(accountId: string, filters: SavedFilter[]): Promise<void> {
  await updateFilters(accountId, (current) => {
    current.splice(0, current.length, ...filters);
    return true;
  });
}
