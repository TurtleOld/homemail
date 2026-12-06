/**
 * Keyed in-process mutex for short critical sections.
 *
 * Waiters for one key run one after another; different keys never block each
 * other. The entry disappears once the last waiter finishes, so a failed request
 * cannot leave a permanent lock behind — unlike a lock file, which survives a
 * crash until an operator removes it.
 *
 * The mutex lives in one process: it serialises the request handlers and workers
 * that share it, and it is the cheap guard for a section that is short compared
 * to a storage transaction.
 */

const chains = new Map<string, Promise<unknown>>();

/**
 * Runs a function while holding the mutex of one key.
 *
 * Args:
 *   key: Identity of the guarded resource.
 *   fn: Critical section; it runs after every earlier holder of the key.
 *
 * Returns:
 *   Whatever the critical section returns; its rejection reaches the caller
 *   without breaking the queue for later holders.
 */
export async function withInProcessLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const run = previous.then(() => fn());
  // The stored link never rejects, so one failure does not poison the queue.
  const link = run.then(
    () => undefined,
    () => undefined
  );
  chains.set(key, link);

  try {
    return await run;
  } finally {
    if (chains.get(key) === link) chains.delete(key);
  }
}
