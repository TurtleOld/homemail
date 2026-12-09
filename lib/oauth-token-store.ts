import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { logger } from './logger';
import {
  atomicWriteFile,
  decryptData,
  encryptData,
  fileVersion,
  withStorageLock,
  writtenFileVersion,
  StorageReadError,
} from './storage';

const DATA_DIR = process.env.DATA_DIR || (process.env.NODE_ENV === 'production' ? '/app/data' : path.join(process.cwd(), 'data'));
const TOKENS_FILE = path.join(DATA_DIR, 'oauth_tokens.enc');

/** Lock key serializing every oauth_tokens.enc read-modify-write cycle. */
const TOKENS_LOCK_KEY = 'oauth-tokens';

/**
 * Run a token lifecycle operation for one account under the lock shared by
 * sign-in, refresh and logout.
 *
 * The operations must not interleave: a refresh that started before a logout
 * would otherwise write the token back after it was revoked, and a sign-in that
 * lost the race would have its fresh token deleted. The lock order is always
 * account-lock → token-file-lock, so nesting inside cannot deadlock.
 *
 * Args:
 *   accountId: Account whose token lifecycle is guarded. It is digested, not
 *     embedded: account ids are addresses and may hold characters the storage
 *     key validation rejects.
 *   fn: Operation to run while the lock is held.
 *
 * Returns:
 *   Whatever `fn` returned.
 */
export async function withAccountTokenLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  const digest = crypto.createHash('sha256').update(accountId).digest('hex');
  return withStorageLock(`oauth-refresh:${digest}`, fn);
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

let tokensCache: Map<string, StoredToken> | null = null;
let tokensCacheVersion = '';
let tokensLoad: { version: string; promise: Promise<Map<string, StoredToken>> } | null = null;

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
 * Read and decrypt the token file.
 *
 * Returns:
 *   The stored tokens, plus whether unusable entries were found so the caller
 *   can schedule the cleanup write.
 *
 * Raises:
 *   StorageReadError: The file exists but cannot be read, decrypted or parsed.
 *     Falling back to an empty map here would let the next save wipe every
 *     token this process failed to read.
 */
async function readTokensFile(): Promise<{ tokens: Map<string, StoredToken>; expired: boolean }> {
  const tokens = new Map<string, StoredToken>();

  let encrypted: string;
  try {
    encrypted = await fs.readFile(TOKENS_FILE, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { tokens, expired: false };
    }
    logger.error('[OAuthTokenStore] Failed to read tokens', code);
    throw new StorageReadError(TOKENS_LOCK_KEY, code);
  }

  const decrypted = decryptData(encrypted.trim());
  if (!decrypted) {
    logger.error('[OAuthTokenStore] Failed to read tokens', 'DECRYPT_FAILED');
    throw new StorageReadError(TOKENS_LOCK_KEY, 'DECRYPT_FAILED');
  }

  let parsed: Record<string, StoredToken>;
  try {
    parsed = JSON.parse(decrypted) as Record<string, StoredToken>;
  } catch {
    logger.error('[OAuthTokenStore] Failed to read tokens', 'INVALID_JSON');
    throw new StorageReadError(TOKENS_LOCK_KEY, 'INVALID_JSON');
  }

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
 * Write the token map to disk.
 *
 * Args:
 *   tokens: Tokens to persist.
 *
 * Returns:
 *   Version of the file after the write.
 */
async function writeTokensFile(tokens: Map<string, StoredToken>): Promise<string> {
  await atomicWriteFile(TOKENS_FILE, encryptData(JSON.stringify(Object.fromEntries(tokens))));
  return writtenFileVersion(TOKENS_FILE);
}

/**
 * Drop tokens that expired without a refresh token, in place.
 *
 * Args:
 *   tokens: Tokens read from disk, possibly holding unusable records.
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
 * Run a read-modify-write cycle on the token file under the storage lock.
 *
 * The file is re-read inside the lock rather than taken from the cache: another
 * worker may have refreshed a token or deleted it on logout since this process
 * last looked, and writing the cached map would resurrect or overwrite it.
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
    const { tokens } = await readTokensFile();
    const result = mutate(tokens);

    // Published only after the write succeeds, so a failed write leaves every
    // reader with what is still on disk.
    const version = await writeTokensFile(tokens);
    if (version === '') {
      // Written, but the file cannot be inspected: drop the cache so the next
      // read reloads instead of trusting a version it cannot verify.
      tokensCache = null;
      tokensCacheVersion = '';
    } else {
      tokensCache = tokens;
      tokensCacheVersion = version;
    }
    return result;
  });
}

/**
 * Fill the cache from disk and return it.
 *
 * Args:
 *   version: File version observed before the read.
 *
 * Returns:
 *   The tokens read from disk.
 */
async function readTokens(version: string): Promise<Map<string, StoredToken>> {
  const { tokens, expired } = await readTokensFile();
  if (expired) {
    return mutateTokens(pruneExpiredTokens);
  }

  // Adopt the cache only if the file did not change while it was read, so a
  // slower reader cannot publish an older version over a newer one.
  if ((await fileVersion(TOKENS_FILE)) === version) {
    tokensCache = tokens;
    tokensCacheVersion = version;
  }
  return tokens;
}

export class OAuthTokenStore {
  /**
   * Invalidate the in-memory cache so the next loadTokens() re-reads from disk.
   * Useful for background processes (daemon, worker) that need to pick up tokens
   * saved by a different Next.js worker or process.
   */
  invalidateCache(): void {
    tokensCache = null;
    tokensCacheVersion = '';
  }

  /**
   * Return the stored tokens, re-reading the file when another process has
   * written a newer version.
   *
   * Returns:
   *   Tokens keyed by account id; empty when nothing is stored.
   *
   * Raises:
   *   StorageReadError: The file exists but cannot be read or decrypted.
   */
  async loadTokens(): Promise<Map<string, StoredToken>> {
    // The class is instantiated per call site while the cache is module-level,
    // so every instance sees what another worker last wrote.
    const version = await fileVersion(TOKENS_FILE);
    if (tokensCache !== null && version === tokensCacheVersion) {
      return tokensCache;
    }

    // Callers that observed the same version share one read; a caller that saw
    // a newer file starts its own. Handing callers a half-populated cache reads
    // as "no token" and triggers a pointless re-authorisation.
    if (tokensLoad?.version !== version) {
      const promise = readTokens(version).finally(() => {
        if (tokensLoad?.promise === promise) {
          tokensLoad = null;
        }
      });
      tokensLoad = { version, promise };
    }

    return tokensLoad.promise;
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
    next: Omit<StoredToken, 'accountId' | 'issuedAt'>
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
