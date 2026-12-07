/**
 * Serialises draft saves that can arrive while one is already running.
 *
 * An autosave timer, a closing editor and an explicit save can all fire inside
 * one request window. Running them in parallel would race two saves of the same
 * draft — each replacing the revision the other addresses — so callers share a
 * single run: the first request starts it, later requests join it, and the run
 * repeats only when the state the finished save described has changed again.
 */

/** Options of {@link createSaveQueue}. */
export type SaveQueueOptions<T> = {
  /** Whether the state a finished save described has changed since. */
  hasPendingChanges: () => boolean;
  /** Whether an outcome ends the run; a failed save is not retried. */
  isFinal: (result: T) => boolean;
};

/** A queue of draft saves that never runs two requests at once. */
export type SaveQueue<T> = {
  /** Runs a save, or joins the one in progress, and resolves with its outcome. */
  run(): Promise<T>;
  /** Waits for the run in progress without starting a new one. */
  wait(): Promise<T | null>;
};

/**
 * Creates a save queue.
 *
 * Args:
 *   save: Performs one save of the current state and reports its outcome.
 *   options: How to tell that another save is needed, and that no retry may follow.
 *
 * Returns:
 *   The queue, sharing one promise with every caller of the same run.
 */
export function createSaveQueue<T>(
  save: () => Promise<T>,
  { hasPendingChanges, isFinal }: SaveQueueOptions<T>
): SaveQueue<T> {
  let running: Promise<T> | null = null;
  let requested = false;

  const runLoop = async (): Promise<T> => {
    requested = false;
    let result = await save();

    while (requested && !isFinal(result) && hasPendingChanges()) {
      requested = false;
      result = await save();
    }

    requested = false;
    return result;
  };

  return {
    run() {
      requested = true;
      if (running) return running;

      const job = runLoop().finally(() => {
        if (running === job) running = null;
      });
      running = job;
      return job;
    },
    wait() {
      return running ?? Promise.resolve(null);
    },
  };
}
