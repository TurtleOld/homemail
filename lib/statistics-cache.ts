/**
 * Short-lived cache of the mailbox statistics response.
 *
 * The dashboard asks for statistics far more often than the numbers move, and a
 * recount walks the whole charted period of two mailboxes on the mail server.
 * Keeping the last answer per account for a short window turns a repeated open
 * into a response the mail server never sees.
 */

const STATISTICS_CACHE_TTL_MS = 60_000;

const statisticsCache = new Map<string, { body: unknown; expiresAt: number }>();

/**
 * Reads the cached statistics response of an account.
 *
 * Args:
 *   accountId: Account the statistics belong to.
 *
 * Returns:
 *   The cached body while it is still fresh, or undefined.
 */
export function readStatisticsCache<T>(accountId: string): T | undefined {
  const entry = statisticsCache.get(accountId);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    statisticsCache.delete(accountId);
    return undefined;
  }
  return entry.body as T;
}

/**
 * Stores a statistics response for the cache window.
 *
 * Args:
 *   accountId: Account the statistics belong to.
 *   body: Response body to serve again while it stays fresh.
 */
export function writeStatisticsCache(accountId: string, body: unknown): void {
  statisticsCache.set(accountId, { body, expiresAt: Date.now() + STATISTICS_CACHE_TTL_MS });
}

/** Drops every cached statistics response. */
export function clearStatisticsCache(): void {
  statisticsCache.clear();
}
