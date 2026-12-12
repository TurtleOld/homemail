/**
 * Temporary storage for OAuth state and PKCE verifiers
 * Used during Authorization Code Flow to prevent CSRF and validate PKCE
 *
 * Next.js production runs several worker processes that all read and write the
 * same slot, so every read-modify-write cycle runs under the storage lock from
 * `lib/storage.ts` and the file itself is replaced atomically. Two workers
 * finishing the same callback, or two sign-ins starting at once, therefore
 * cannot drop each other's state.
 */

import {
  readEncryptedStorage,
  writeEncryptedStorage,
  withStorageLock,
} from './storage';

/**
 * Storage key of the encrypted state slot. It doubles as the lock key: the
 * storage lock is a `.lock` file recorded next to the slot, so the two files
 * stay together and no other collection's key is taken.
 */
const STATES_STORAGE_KEY = 'oauth-states';

// States are short-lived (10 minutes max)
const STATE_TTL = 10 * 60 * 1000; // 10 minutes

// A consumed state is kept briefly with its marker, so that a duplicate
// request arriving within that window gets null (not an error) and the callback
// handler can check the session instead.
const CONSUMED_STATE_TTL = 30 * 1000;

export interface OAuthState {
  state: string;
  codeVerifier: string;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number; // set when consumed, kept briefly so duplicate requests can detect it
  /** Validated relative path to return to after sign-in, if the flow started from a protected page. */
  redirectTo?: string;
}

/**
 * Read the state slot as it is on disk.
 *
 * Returns:
 *   Every stored record, expired and consumed ones included, so a mutation can
 *   prune what it sees and rewrite the slot only when something changed.
 *
 * Raises:
 *   StorageReadError: The slot exists but cannot be decrypted or parsed. Every
 *     state it holds would otherwise read as unknown.
 */
async function readStoredStates(): Promise<Record<string, OAuthState>> {
  return readEncryptedStorage<Record<string, OAuthState>>(STATES_STORAGE_KEY, {});
}

/**
 * Keep the records that are still inside their lifetime.
 *
 * Args:
 *   stored: Records as they are on disk.
 *
 * Returns:
 *   Live states keyed by the state value.
 */
function liveStates(stored: Record<string, OAuthState>): Map<string, OAuthState> {
  const now = Date.now();
  const states = new Map<string, OAuthState>();
  for (const [state, data] of Object.entries(stored)) {
    if (data.expiresAt > now) {
      states.set(state, data);
    }
  }
  return states;
}

/**
 * Replace the state slot with the given records.
 *
 * Args:
 *   states: Live records to persist; anything else is dropped.
 */
async function writeStates(states: Map<string, OAuthState>): Promise<void> {
  await writeEncryptedStorage(STATES_STORAGE_KEY, Object.fromEntries(states));
}

/**
 * Store OAuth state, its PKCE verifier and the destination to return to.
 *
 * Args:
 *   state: CSRF state generated for this flow.
 *   codeVerifier: PKCE verifier matching the challenge sent to the server.
 *   redirectTo: Relative path to return to after sign-in; already validated by
 *     the caller, since it is replayed as a browser redirect.
 */
export async function storeOAuthState(
  state: string,
  codeVerifier: string,
  redirectTo?: string
): Promise<void> {
  await withStorageLock(STATES_STORAGE_KEY, async () => {
    const states = liveStates(await readStoredStates());
    const now = Date.now();
    states.set(state, {
      state,
      codeVerifier,
      createdAt: now,
      expiresAt: now + STATE_TTL,
      ...(redirectTo ? { redirectTo } : {}),
    });
    await writeStates(states);
  });
}

/**
 * Check if a state was recently consumed (by another worker).
 *
 * Returns:
 *   True if the state still exists and carries a consumedAt timestamp.
 */
export async function isStateRecentlyConsumed(state: string): Promise<boolean> {
  // A pure read needs no lock: writes replace the slot atomically, so a reader
  // observes either the previous content or the new one, never a partial file.
  return liveStates(await readStoredStates()).get(state)?.consumedAt !== undefined;
}

/**
 * Retrieve and consume OAuth state (one-time use).
 *
 * The read and the write share one lock, so two workers cannot both claim the
 * same state.
 *
 * Args:
 *   state: State carried back by the authorization server.
 *
 * Returns:
 *   The PKCE verifier and the recorded redirect path, or null when the state
 *   is unknown, expired or already consumed.
 */
export async function consumeOAuthState(
  state: string
): Promise<{ codeVerifier: string; redirectTo?: string } | null> {
  return withStorageLock(STATES_STORAGE_KEY, async () => {
    const states = liveStates(await readStoredStates());
    const data = states.get(state);

    if (!data) {
      // Unknown or expired: nothing to claim and nothing worth writing.
      return null;
    }

    // Already consumed by another worker - return null
    // The callback handler will check for an existing session
    if (data.consumedAt !== undefined) {
      return null;
    }

    const { codeVerifier, redirectTo } = data;

    states.set(state, {
      ...data,
      consumedAt: Date.now(),
      expiresAt: Date.now() + CONSUMED_STATE_TTL,
    });
    await writeStates(states);

    return { codeVerifier, redirectTo };
  });
}

/**
 * Clean up expired and old consumed states (called periodically).
 */
export async function cleanupExpiredStates(): Promise<void> {
  await withStorageLock(STATES_STORAGE_KEY, async () => {
    const stored = await readStoredStates();
    const states = liveStates(stored);

    // Nothing to prune: a rewrite would only cost a write.
    if (states.size === Object.keys(stored).length) {
      return;
    }

    await writeStates(states);
  });
}

// Cleanup expired states every 5 minutes
if (typeof setInterval !== 'undefined') {
  setInterval(() => {
    cleanupExpiredStates().catch((err) => {
      console.error('Failed to cleanup expired OAuth states:', err);
    });
  }, 5 * 60 * 1000);
}
