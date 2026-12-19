import crypto from 'node:crypto';
import {
  readEncryptedStorage,
  writeEncryptedStorage,
  withStorageLock,
  StorageReadError,
} from './storage';
import { withStorageLease, type StorageLease } from './database';

const TOKENS_STORAGE_KEY = 'oauth-tokens';

/** Lock key serializing every OAuth token read-modify-write cycle. */
const TOKENS_LOCK_KEY = 'oauth-tokens';

/**
 * Run a token lifecycle operation for one account under the cross-process lease
 * shared by sign-in, refresh and logout.
 *
 * The operations must not interleave: a refresh that started before a logout
 * would otherwise write the token back after it was revoked, and a sign-in that
 * lost the race would have its fresh token deleted. The lease is a short row
 * with an expiry rather than an open SQLite write transaction, so an OAuth HTTP
 * request does not block unrelated database writers.
 *
 * Args:
 *   accountId: Account whose token lifecycle is guarded. It is digested, not
 *     embedded: account ids are addresses and may hold characters the storage
 *     key validation rejects.
 *   fn: Operation to run while the lease is held.
 *
 * Returns:
 *   Whatever `fn` returned.
 */
export async function withAccountTokenLock<T>(
  accountId: string,
  fn: (lease: StorageLease) => Promise<T>,
): Promise<T> {
  const digest = crypto.createHash('sha256').update(accountId).digest('hex');
  return withStorageLease(`oauth-refresh:${digest}`, fn);
}

export interface StoredToken {
  accountId: string;
  accessToken: string;
  tokenType: string;
  expiresAt?: number;
  refreshToken?: string;
  scopes?: string[];
  issuedAt: number;
}

/**
 * Tell whether a token is past its expiry and cannot be refreshed.
 *
 * Args:
 *   token: Stored token to inspect.
 *
 * Returns:
 *   True when the token is unusable and should be dropped.
 */
function isExpiredWithoutRefresh(token: StoredToken): boolean {
  return Boolean(token.expiresAt && token.expiresAt <= Date.now() && !token.refreshToken);
}

/**
 * Read and decrypt the stored tokens.
 *
 * Returns:
 *   The stored tokens, plus whether unusable entries were found so the caller
 *   can schedule the cleanup write.
 *
 * Raises:
 *   StorageReadError: The slot exists but cannot be decrypted or parsed.
 *     Falling back to an empty map here would let the next save wipe every
 *     token this process failed to read.
 */
async function readTokens(): Promise<{ tokens: Map<string, StoredToken>; expired: boolean }> {
  let parsed: Record<string, StoredToken>;
  try {
    parsed = await readEncryptedStorage<Record<string, StoredToken>>(TOKENS_STORAGE_KEY, {});
  } catch (error) {
    if (error instanceof StorageReadError) {
      throw new StorageReadError(TOKENS_LOCK_KEY, error.code);
    }
    throw error;
  }

  const tokens = new Map<string, StoredToken>();
  const now = Date.now();
  let expired = false;
  for (const [accountId, token] of Object.entries(parsed)) {
    if (!token.expiresAt || token.expiresAt > now || token.refreshToken) {
      tokens.set(accountId, token);
    } else {
      expired = true;
    }
  }
  return { tokens, expired };
}

/**
 * Persist the token map as one encrypted slot.
 *
 * Args:
 *   tokens: Tokens to persist.
 */
async function writeTokens(tokens: Map<string, StoredToken>): Promise<void> {
  await writeEncryptedStorage(TOKENS_STORAGE_KEY, Object.fromEntries(tokens));
}

/**
 * Drop tokens that expired without a refresh token, in place.
 *
 * Args:
 *   tokens: Tokens read from storage, possibly holding unusable records.
 *
 * Returns:
 *   The same map, without the unusable records.
 */
function pruneExpiredTokens(tokens: Map<string, StoredToken>): Map<string, StoredToken> {
  for (const [accountId, token] of tokens.entries()) {
    if (isExpiredWithoutRefresh(token)) {
      tokens.delete(accountId);
    }
  }
  return tokens;
}

/**
 * Run a read-modify-write cycle on the token slot under the storage lock.
 *
 * The slot is re-read inside the lock rather than taken from a cache: another
 * worker may have refreshed a token or deleted it on logout since this process
 * last looked, and writing a stale map would resurrect or overwrite it.
 *
 * Args:
 *   mutate: Applies the change to the freshly read tokens; the return value is
 *     passed through to the caller.
 *
 * Returns:
 *   Whatever `mutate` returned.
 */
async function mutateTokens<T>(mutate: (tokens: Map<string, StoredToken>) => T): Promise<T> {
  return withStorageLock(TOKENS_LOCK_KEY, async () => {
    const { tokens } = await readTokens();
    const result = mutate(tokens);
    await writeTokens(tokens);
    return result;
  });
}

export class OAuthTokenStore {
  /**
   * Kept for callers that used to invalidate an in-memory token cache.
   * Tokens are read from SQLite on every call, so there is nothing cached.
   */
  invalidateCache(): void {}

  /**
   * Return the stored tokens.
   *
   * Returns:
   *   Tokens keyed by account id; empty when nothing is stored.
   *
   * Raises:
   *   StorageReadError: The slot exists but cannot be read or decrypted.
   */
  async loadTokens(): Promise<Map<string, StoredToken>> {
    const { tokens, expired } = await readTokens();
    if (expired) {
      return mutateTokens(pruneExpiredTokens);
    }
    return tokens;
  }

  /**
   * Return the token stored for an account, dropping one that expired without
   * a refresh token.
   *
   * Args:
   *   accountId: Account to look up.
   *
   * Returns:
   *   The stored token, or null when there is none or it is unusable.
   */
  async getToken(accountId: string): Promise<StoredToken | null> {
    const tokens = await this.loadTokens();
    const token = tokens.get(accountId);

    if (!token) {
      return null;
    }

    if (!isExpiredWithoutRefresh(token)) {
      return token;
    }

    // Re-check under the lock and delete only if the record is still expired:
    // another process may have refreshed it into a usable token since the map
    // above was read, and deleting that would throw away a working session.
    return mutateTokens((latest) => {
      const current = latest.get(accountId);
      if (!current) {
        return null;
      }

      if (!isExpiredWithoutRefresh(current)) {
        return current;
      }

      latest.delete(accountId);
      return null;
    });
  }

  async saveToken(accountId: string, token: Omit<StoredToken, 'accountId' | 'issuedAt'>): Promise<void> {
    const storedToken: StoredToken = {
      accountId,
      ...token,
      issuedAt: Date.now(),
    };

    await mutateTokens((tokens) => tokens.set(accountId, storedToken));
  }

  /**
   * Store a token that was refreshed from `previous`, unless another process
   * replaced it in the meantime.
   *
   * Args:
   *   accountId: Account the token belongs to.
   *   previous: Record the refresh was started from.
   *   next: Fields of the refreshed token.
   *
   * Returns:
   *   The token now stored for the account: `next` when this call wrote it, or
   *   the record another process stored meanwhile. Null when the token is gone
   *   (a logout ran while the refresh was in flight), so the caller must not
   *   re-create it.
   */
  async saveRefreshedToken(
    accountId: string,
    previous: StoredToken,
    next: Omit<StoredToken, 'accountId' | 'issuedAt'>,
  ): Promise<StoredToken | null> {
    return mutateTokens((tokens) => {
      const current = tokens.get(accountId);
      if (!current) {
        return null;
      }

      if (
        current.refreshToken !== previous.refreshToken ||
        current.accessToken !== previous.accessToken
      ) {
        return current;
      }

      const storedToken: StoredToken = {
        accountId,
        ...next,
        issuedAt: Date.now(),
      };
      tokens.set(accountId, storedToken);
      return storedToken;
    });
  }

  async deleteToken(accountId: string): Promise<void> {
    await mutateTokens((tokens) => tokens.delete(accountId));
  }

  /**
   * Delete a token only while the stored record is still the one the caller
   * acted on.
   *
   * Args:
   *   accountId: Account the token belongs to.
   *   expected: Record the caller used, or null when it saw none.
   *
   * Returns:
   *   True when the record was deleted.
   */
  async deleteTokenIfMatches(accountId: string, expected: StoredToken | null): Promise<boolean> {
    if (!expected) {
      return false;
    }

    return mutateTokens((tokens) => {
      const current = tokens.get(accountId);
      if (!current) {
        return false;
      }

      // Signed in again (or refreshed) while the caller was revoking the old
      // token: the newer record must survive this deletion.
      if (
        current.accessToken !== expected.accessToken ||
        current.refreshToken !== expected.refreshToken
      ) {
        return false;
      }

      tokens.delete(accountId);
      return true;
    });
  }

  async clearAllTokens(): Promise<void> {
    await mutateTokens((tokens) => tokens.clear());
  }

  async hasValidToken(accountId: string): Promise<boolean> {
    const token = await this.getToken(accountId);
    return token !== null;
  }
}
