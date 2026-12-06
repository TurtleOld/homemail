/**
 * Behaviour of the save queue shared by autosave, closing and sending.
 *
 * The saves are driven with deferred responses, so the overlap between a timer,
 * a closing editor and a send is what these tests actually exercise.
 */

import { describe, expect, it, vi } from 'vitest';
import { createSaveQueue, type SaveQueueOptions } from '@/lib/draft-save-queue';

type Outcome = { status: 'saved' | 'failed'; revision: number };

/** A save whose response the test releases by hand. */
function deferredSave() {
  let release: (outcome: Outcome) => void = () => {};
  const save = vi.fn(
    () =>
      new Promise<Outcome>((resolve) => {
        release = resolve;
      })
  );

  return {
    save,
    /** Resolves the pending save and lets its caller continue. */
    async finish(outcome: Outcome) {
      release(outcome);
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

function queueOf(save: () => Promise<Outcome>, options: Partial<SaveQueueOptions<Outcome>> = {}) {
  return createSaveQueue(save, {
    hasPendingChanges: options.hasPendingChanges ?? (() => false),
    isFinal: options.isFinal ?? ((result) => result.status === 'failed'),
  });
}

describe('createSaveQueue', () => {
  it('shares one request with a caller that arrives while a save is running', async () => {
    const { save, finish } = deferredSave();
    const queue = queueOf(save);

    const autosave = queue.run();
    const closing = queue.run();
    expect(save).toHaveBeenCalledOnce();

    await finish({ status: 'saved', revision: 1 });

    await expect(autosave).resolves.toEqual({ status: 'saved', revision: 1 });
    await expect(closing).resolves.toEqual({ status: 'saved', revision: 1 });
  });

  it('saves again when the state changed while the request was running', async () => {
    const { save, finish } = deferredSave();
    let dirty = true;
    const queue = queueOf(save, { hasPendingChanges: () => dirty });

    const closing = queue.run();
    // The user removes a file while the request is on the wire.
    dirty = true;
    const closingAgain = queue.run();
    await finish({ status: 'saved', revision: 1 });

    expect(save).toHaveBeenCalledTimes(2);
    dirty = false;
    await finish({ status: 'saved', revision: 2 });

    // Both callers settle on the outcome that covers the newest revision.
    await expect(closing).resolves.toEqual({ status: 'saved', revision: 2 });
    await expect(closingAgain).resolves.toEqual({ status: 'saved', revision: 2 });
  });

  it('does not retry a failed save even when changes are pending', async () => {
    const { save, finish } = deferredSave();
    const queue = queueOf(save, { hasPendingChanges: () => true });

    const first = queue.run();
    const second = queue.run();
    await finish({ status: 'failed', revision: 1 });

    expect(save).toHaveBeenCalledOnce();
    await expect(first).resolves.toEqual({ status: 'failed', revision: 1 });
    await expect(second).resolves.toEqual({ status: 'failed', revision: 1 });
  });

  it('lets a caller wait for the running save without starting one', async () => {
    const { save, finish } = deferredSave();
    const queue = queueOf(save);
    const state = { draftId: 'draft-a' };

    const autosave = queue.run();
    state.draftId = 'draft-b'; // the save reports the replacement it created

    // Sending waits for that request, then reads the replaced draft id.
    const sending = queue.wait();
    expect(save).toHaveBeenCalledOnce();
    await finish({ status: 'saved', revision: 1 });
    await sending;
    expect(state.draftId).toBe('draft-b');

    await expect(queue.wait()).resolves.toBeNull();
    await autosave;
  });
});
