/**
 * Process-wide pause state for accounts whose OAuth grant needs a new
 * authorization.
 *
 * The daemon watcher, the periodic full scan and the manual trigger all share
 * this state, so a dead grant stops every background poller instead of having
 * each one repeat the same failing request on its own interval.
 */

declare global {
  var __autoSortPausedAccounts: Map<string, number> | undefined;
}

function pausedAccounts(): Map<string, number> {
  if (!globalThis.__autoSortPausedAccounts) {
    globalThis.__autoSortPausedAccounts = new Map();
  }
  return globalThis.__autoSortPausedAccounts;
}

/**
 * Pauses background work for one account until a new authorization arrives.
 *
 * Args:
 *   accountId: Account whose grant was rejected.
 */
export function pauseAutoSortAccount(accountId: string): void {
  pausedAccounts().set(accountId, Date.now());
}

/**
 * Ends the pause for one account.
 *
 * Args:
 *   accountId: Account that was authorized again or removed.
 */
export function resumeAutoSortAccount(accountId: string): void {
  pausedAccounts().delete(accountId);
}

/**
 * Tells whether background work for an account is paused.
 *
 * Args:
 *   accountId: Account to check.
 */
export function isAutoSortAccountPaused(accountId: string): boolean {
  return pausedAccounts().has(accountId);
}

/**
 * Lists paused accounts together with when they were paused.
 *
 * Returns:
 *   Account ids and pause timestamps.
 */
export function listPausedAutoSortAccounts(): Array<[string, number]> {
  return [...pausedAccounts().entries()];
}
