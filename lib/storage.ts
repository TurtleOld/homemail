import { logger } from './logger';
import { decryptData, encryptData } from './storage-crypto';
import { replaceContactsIndex } from './contacts-index';
import {
  runStorageRead,
  runStorageWrite,
  withStorageTransaction,
  type StorageDatabase,
} from './database';

export { encryptData, decryptData };

export interface StoredSession {
  sessionId: string;
  accountId: string;
  email: string;
  expiresAt: number;
  cookieValue: string;
}

const STORAGE_KEY_RE = /^[a-zA-Z0-9_\-:@.+]{1,256}$/;
const SESSION_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Validate a storage slot key before it reaches SQL.
 *
 * Args:
 *   key: Storage key scoped to an account or feature.
 *
 * Raises:
 *   Error: The key contains unsupported characters, a traversal sequence, or
 *     exceeds the maximum length.
 */
export function assertValidStorageKey(key: string): void {
  if (!STORAGE_KEY_RE.test(key) || key.includes('..')) {
    throw Object.assign(new Error('Invalid storage key'), {
      code: key.includes('..') ? 'SECURITY_PATH_TRAVERSAL' : 'SECURITY_INVALID_KEY',
    });
  }
}

/**
 * Raised when a stored value exists but cannot be read or decoded.
 *
 * The message carries only the key and an error code. Node's JSON parse errors
 * quote a fragment of the input, so forwarding the original error could leak
 * stored secrets into route logs.
 */
export class StorageReadError extends Error {
  readonly code: string | undefined;

  constructor(key: string, code?: string) {
    super(`Failed to read storage "${key}"${code ? ` (${code})` : ''}`);
    this.name = 'StorageReadError';
    this.code = code;
  }
}

/**
 * Log a sanitized diagnostic and abort the operation.
 *
 * Returning `defaultValue` on a corrupt value would let the next write replace
 * data the process never managed to read.
 *
 * Args:
 *   key: Storage key that failed.
 *   code: Stable error code, if one is known.
 *   error: Original failure, used only for its name in the log.
 *
 * Raises:
 *   StorageReadError: Always.
 */
function failStorageRead(key: string, code: string | undefined, error?: unknown): never {
  logger.error(
    `[storage] Failed to read "${key}"`,
    code ?? (error instanceof Error ? error.name : 'unknown'),
  );
  throw new StorageReadError(key, code);
}

function rowToSession(row: {
  session_id: string;
  account_id: string;
  email: string;
  expires_at: number;
  cookie_value: string;
}): StoredSession {
  return {
    sessionId: row.session_id,
    accountId: row.account_id,
    email: row.email,
    expiresAt: row.expires_at,
    cookieValue: row.cookie_value,
  };
}

function upsertSession(db: StorageDatabase, session: StoredSession): void {
  db.prepare(
    `INSERT INTO sessions (session_id, account_id, email, expires_at, cookie_value)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       account_id = excluded.account_id,
       email = excluded.email,
       expires_at = excluded.expires_at,
       cookie_value = excluded.cookie_value`,
  ).run(
    session.sessionId,
    session.accountId,
    session.email,
    session.expiresAt,
    session.cookieValue,
  );
}

/**
 * Return the live sessions, pruning any row that expired since it was stored.
 *
 * Returns:
 *   Sessions keyed by session id.
 */
export async function loadSessions(): Promise<Map<string, StoredSession>> {
  const now = Date.now();
  const rows = await runStorageRead(
    (db) =>
      db
        .prepare('SELECT session_id, account_id, email, expires_at, cookie_value FROM sessions')
        .all() as Array<{
        session_id: string;
        account_id: string;
        email: string;
        expires_at: number;
        cookie_value: string;
      }>,
  );

  const sessions = new Map<string, StoredSession>();
  let hasExpired = false;
  for (const row of rows) {
    const session = rowToSession(row);
    if (session.expiresAt > now) {
      sessions.set(session.sessionId, session);
    } else {
      hasExpired = true;
    }
  }

  if (hasExpired) {
    await runStorageWrite((db) => {
      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    });
  }

  return sessions;
}

/**
 * Delete session rows whose expiry has passed.
 */
export async function cleanupExpiredSessions(): Promise<void> {
  const now = Date.now();
  await runStorageWrite((db) => {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  });
}

/**
 * Find a live session by the value stored in its cookie.
 *
 * Args:
 *   cookieValue: Encrypted cookie payload.
 *
 * Returns:
 *   The stored session, or null when it is missing or expired.
 */
export async function getSessionByCookie(cookieValue: string): Promise<StoredSession | null> {
  const now = Date.now();
  const row = await runStorageRead(
    (db) =>
      db
        .prepare(
          `SELECT session_id, account_id, email, expires_at, cookie_value
           FROM sessions
           WHERE cookie_value = ? AND expires_at > ?
           LIMIT 1`,
        )
        .get(cookieValue, now) as
        | {
            session_id: string;
            account_id: string;
            email: string;
            expires_at: number;
            cookie_value: string;
          }
        | undefined,
  );
  return row ? rowToSession(row) : null;
}

/**
 * Persist a session record.
 *
 * Args:
 *   session: Session to store; an already expired record is removed instead.
 */
export async function saveSession(session: StoredSession): Promise<void> {
  await runStorageWrite((db) => {
    if (session.expiresAt <= Date.now()) {
      db.prepare('DELETE FROM sessions WHERE session_id = ?').run(session.sessionId);
      return;
    }
    upsertSession(db, session);
  });
}

/**
 * Remove one stored session.
 *
 * Args:
 *   sessionId: Id of the session to delete.
 */
export async function deleteSession(sessionId: string): Promise<void> {
  await runStorageWrite((db) => {
    db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
  });
}

/**
 * Replace one stored session unless another request has deleted it.
 *
 * The read, the presence check and the write share one transaction, so a
 * logout that lands while a request renews its session cannot be undone by
 * the renewal.
 *
 * Args:
 *   sessionId: Id of the session to update.
 *   update: Receives the stored record and returns its replacement.
 *
 * Returns:
 *   The stored record after the update, or null when the session is gone.
 */
export async function updateSessionIfPresent(
  sessionId: string,
  update: (session: StoredSession) => StoredSession,
): Promise<StoredSession | null> {
  return runStorageWrite((db) => {
    const row = db
      .prepare(
        `SELECT session_id, account_id, email, expires_at, cookie_value
         FROM sessions
         WHERE session_id = ? AND expires_at > ?`,
      )
      .get(sessionId, Date.now()) as
      | {
          session_id: string;
          account_id: string;
          email: string;
          expires_at: number;
          cookie_value: string;
        }
      | undefined;
    if (!row) {
      return null;
    }

    const next = update(rowToSession(row));
    upsertSession(db, next);
    return next;
  });
}

/**
 * Count the live sessions belonging to an account.
 *
 * Args:
 *   accountId: Account whose sessions are counted.
 *
 * Returns:
 *   Number of unexpired sessions.
 */
export async function countAccountSessions(accountId: string): Promise<number> {
  const row = await runStorageRead(
    (db) =>
      db
        .prepare('SELECT COUNT(*) AS count FROM sessions WHERE account_id = ? AND expires_at > ?')
        .get(accountId, Date.now()) as { count: number },
  );
  return row.count;
}

/**
 * Read a JSON storage slot.
 *
 * Args:
 *   key: Storage key scoped to an account or feature.
 *   defaultValue: Value used only when the slot has not been created yet.
 *
 * Returns:
 *   Parsed contents of the slot.
 *
 * Raises:
 *   StorageReadError: The slot exists but cannot be read or parsed.
 */
export async function readStorage<T>(key: string, defaultValue: T): Promise<T> {
  assertValidStorageKey(key);
  const row = await runStorageRead(
    (db) =>
      db.prepare('SELECT value, encrypted FROM storage_slots WHERE key = ?').get(key) as
        | { value: string; encrypted: number }
        | undefined,
  );
  if (!row) {
    return defaultValue;
  }
  if (row.encrypted) {
    failStorageRead(key, 'ENCRYPTED_SLOT');
  }

  try {
    return JSON.parse(row.value) as T;
  } catch (error) {
    failStorageRead(key, undefined, error);
  }
}

/**
 * Tell whether a slot exists, even when its value is an empty array or object.
 *
 * Args:
 *   key: Storage key scoped to an account or feature.
 *
 * Returns:
 *   True when a row for the key is stored.
 */
export async function hasStorageSlot(key: string): Promise<boolean> {
  assertValidStorageKey(key);
  return runStorageRead((db) => Boolean(db.prepare('SELECT 1 FROM storage_slots WHERE key = ?').get(key)));
}

/**
 * Write a JSON storage slot atomically.
 *
 * Args:
 *   key: Storage key scoped to an account or feature.
 *   value: Value to serialize into the slot.
 */
export async function writeStorage<T>(key: string, value: T): Promise<void> {
  assertValidStorageKey(key);
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error('Storage value cannot be serialized to JSON');
  }

  await runStorageWrite((db) => {
    db.prepare(
      `INSERT INTO storage_slots (key, value, encrypted, updated_at)
       VALUES (?, ?, 0, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         encrypted = 0,
         updated_at = excluded.updated_at`,
    ).run(key, serialized, Date.now());

    if (key.startsWith('contacts:')) {
      replaceContactsIndex(db, key.slice('contacts:'.length), value);
    }
  });
}

/**
 * Read an encrypted JSON storage slot.
 *
 * The stored value is a base64url-encoded AES-256-GCM blob (same format as
 * encryptData/decryptData). A decryption or parse failure leaves the slot
 * untouched.
 *
 * Args:
 *   key: Storage key scoped to an account or feature.
 *   defaultValue: Value used only when the slot has not been created yet.
 *
 * Returns:
 *   Decrypted and parsed contents of the slot.
 *
 * Raises:
 *   StorageReadError: The slot exists but cannot be decrypted or parsed.
 */
export async function readEncryptedStorage<T>(key: string, defaultValue: T): Promise<T> {
  assertValidStorageKey(key);
  const row = await runStorageRead(
    (db) =>
      db.prepare('SELECT value FROM storage_slots WHERE key = ?').get(key) as
        | { value: string }
        | undefined,
  );
  if (!row) {
    return defaultValue;
  }

  const decrypted = decryptData(row.value.trim());
  if (!decrypted) {
    failStorageRead(key, 'DECRYPT_FAILED');
  }

  try {
    return JSON.parse(decrypted) as T;
  } catch (error) {
    failStorageRead(key, 'INVALID_JSON', error);
  }
}

/**
 * Write an encrypted JSON storage slot.
 *
 * Data is JSON-serialised then AES-256-GCM encrypted before it reaches SQLite.
 *
 * Args:
 *   key: Storage key scoped to an account or feature.
 *   value: Value to encrypt and store.
 */
export async function writeEncryptedStorage<T>(key: string, value: T): Promise<void> {
  assertValidStorageKey(key);
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error('Storage value cannot be serialized to JSON');
  }
  const encrypted = encryptData(serialized);

  await runStorageWrite((db) => {
    db.prepare(
      `INSERT INTO storage_slots (key, value, encrypted, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         encrypted = 1,
         updated_at = excluded.updated_at`,
    ).run(key, encrypted, Date.now());
  });
}

/**
 * Remove a storage slot if it exists.
 *
 * Args:
 *   key: Storage key scoped to an account or feature.
 */
export async function deleteStorage(key: string): Promise<void> {
  assertValidStorageKey(key);
  await runStorageWrite((db) => {
    db.prepare('DELETE FROM storage_slots WHERE key = ?').run(key);
  });
}

/**
 * Run a read-modify-write cycle on one or more storage keys under one database
 * transaction, so concurrent requests and worker processes cannot overwrite
 * each other's changes.
 *
 * Keys are accepted for call-site readability and validated like storage
 * slot keys; SQLite serialises every writer through its write lock. The cycle
 * body must do its reads and writes through this module.
 *
 * Args:
 *   keys: Storage key or keys the cycle touches.
 *   fn: Work to run while the transaction is held.
 *
 * Returns:
 *   Whatever `fn` returned after the transaction commits.
 */
export async function withStorageLock<T>(
  keys: string | string[],
  fn: () => Promise<T>,
): Promise<T> {
  const orderedKeys = [...new Set(Array.isArray(keys) ? keys : [keys])].sort();
  for (const key of orderedKeys) {
    assertValidStorageKey(key);
  }
  return withStorageTransaction(fn, orderedKeys.join(','));
}

if (typeof setInterval !== 'undefined') {
  const sessionCleanupTimer = setInterval(() => {
    cleanupExpiredSessions().catch((error) => {
      logger.error(
        '[storage] Failed to cleanup expired sessions',
        error instanceof Error ? error.name : 'unknown',
      );
    });
  }, SESSION_CLEANUP_INTERVAL_MS);
  (sessionCleanupTimer as { unref?: () => void }).unref?.();
}
