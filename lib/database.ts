import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrateLegacyJsonData } from './legacy-json-migration';
import { logger } from './logger';

export type StorageDatabase = Database.Database;

/** File name of the SQLite database inside DATA_DIR. */
export const DATABASE_FILENAME = 'homemail.db';

/** How long a writer waits for another process to release the write lock. */
export const BUSY_TIMEOUT_MS = 5_000;

const LOCK_RETRY_MS = 10;
const DEFAULT_LEASE_TTL_MS = 30_000;

interface TransactionContext {
  db: StorageDatabase;
}

const transactionStorage = new AsyncLocalStorage<TransactionContext>();

let currentDataDir: string | null = null;
let readyPromise: Promise<StorageDatabase> | null = null;
let defaultDb: StorageDatabase | null = null;
let transactionDb: StorageDatabase | null = null;
let openInode: number | null = null;
let writeQueue: Promise<void> = Promise.resolve();

/**
 * Resolve the data directory used by the current process.
 *
 * Returns:
 *   `DATA_DIR` when set, `/app/data` in production, otherwise `./data`.
 */
export function resolveDataDir(): string {
  return (
    process.env.DATA_DIR ||
    (process.env.NODE_ENV === 'production' ? '/app/data' : path.join(process.cwd(), 'data'))
  );
}

/**
 * Resolve the absolute path of the HomeMail database.
 *
 * Args:
 *   dataDir: Data directory; defaults to the process data directory.
 *
 * Returns:
 *   Path of `homemail.db` inside the data directory.
 */
export function getDatabasePath(dataDir: string = resolveDataDir()): string {
  return path.join(dataDir, DATABASE_FILENAME);
}

export function createStorageSchema(db: StorageDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_slots (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      encrypted INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contacts (
      account_id TEXT NOT NULL,
      id TEXT NOT NULL,
      email_lower TEXT NOT NULL,
      name_lower TEXT,
      data TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (account_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_contacts_account_email
      ON contacts (account_id, email_lower);
    CREATE INDEX IF NOT EXISTS idx_contacts_account_name
      ON contacts (account_id, name_lower);

    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      email TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      cookie_value TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_cookie
      ON sessions (cookie_value);
    CREATE INDEX IF NOT EXISTS idx_sessions_account
      ON sessions (account_id, expires_at);

    CREATE TABLE IF NOT EXISTS account_settings (
      account_id TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS contacts_fts USING fts5(
      account_id UNINDEXED,
      id UNINDEXED,
      email,
      name,
      tokenize='trigram'
    );

    CREATE TABLE IF NOT EXISTS storage_locks (
      key TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);

  const contactCount = (
    db.prepare('SELECT COUNT(*) AS count FROM contacts').get() as { count: number }
  ).count;
  const ftsCount = (
    db.prepare('SELECT COUNT(*) AS count FROM contacts_fts').get() as { count: number }
  ).count;
  if (contactCount !== ftsCount) {
    db.exec(`
      DELETE FROM contacts_fts;
      INSERT INTO contacts_fts (account_id, id, email, name)
      SELECT account_id, id, email_lower, COALESCE(name_lower, '') FROM contacts;
    `);
  }
}

function openConnection(dbPath: string, busyTimeoutMs: number): StorageDatabase {
  const db = new Database(dbPath);
  if (busyTimeoutMs > 0) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
  } else {
    // A synchronous busy timeout would block this process's event loop while
    // another connection holds the write lock; transaction writers retry
    // asynchronously instead.
    db.pragma('busy_timeout = 0');
  }
  db.pragma('foreign_keys = ON');
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch {
    // Directory ownership may forbid chmod on a read-only mount; SQLite itself
    // still opens the file.
  }
  return db;
}

async function openAndMigrate(dataDir: string): Promise<StorageDatabase> {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = getDatabasePath(dataDir);
  const db = openConnection(dbPath, BUSY_TIMEOUT_MS);
  try {
    createStorageSchema(db);
    await migrateLegacyJsonData(db, dataDir);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Keep the original migration error for the caller.
    }
    throw error;
  }
}

/**
 * Open the HomeMail database for the current DATA_DIR and run the one-time
 * legacy JSON migration before any reader or writer touches it.
 *
 * Returns:
 *   The shared read connection.
 */
function connectionFileChanged(dataDir: string): boolean {
  if (!defaultDb) {
    return false;
  }
  try {
    return fs.statSync(getDatabasePath(dataDir)).ino !== openInode;
  } catch {
    return true;
  }
}

function closeConnections(): void {
  try {
    defaultDb?.close();
  } catch {
    // Connection may already be closed.
  }
  try {
    transactionDb?.close();
  } catch {
    // Connection may already be closed.
  }
  defaultDb = null;
  transactionDb = null;
  openInode = null;
  readyPromise = null;
}

/**
 * Open the HomeMail database for the current DATA_DIR and run the one-time
 * legacy JSON migration before any reader or writer touches it.
 *
 * The cached connection is reopened when DATA_DIR changes or the database file
 * was removed/replaced underneath it, so a long-lived process does not keep
 * writing to an unlinked file.
 *
 * Returns:
 *   The shared read connection.
 */
export async function getStorageDatabase(): Promise<StorageDatabase> {
  const dataDir = resolveDataDir();
  const needsReset =
    currentDataDir !== dataDir ||
    (currentDataDir === dataDir && (connectionFileChanged(dataDir) || !defaultDb));

  if (needsReset && (currentDataDir !== null || defaultDb || transactionDb)) {
    closeConnections();
  }
  currentDataDir = dataDir;

  if (!readyPromise) {
    const opening = openAndMigrate(dataDir)
      .then((db) => {
        defaultDb = db;
        openInode = fs.statSync(getDatabasePath(dataDir)).ino;
        return db;
      })
      .catch((error) => {
        if (readyPromise === opening) {
          readyPromise = null;
        }
        throw error;
      });
    readyPromise = opening;
  }

  return readyPromise;
}

function getTransactionDb(): StorageDatabase {
  if (!transactionDb) {
    transactionDb = openConnection(getDatabasePath(), 0);
  }
  return transactionDb;
}

function acquireProcessWriteLock(): Promise<() => void> {
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = writeQueue;
  writeQueue = previous.then(() => next);
  return previous.then(() => release);
}

function isBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const code = String((error as { code?: unknown }).code ?? '');
  return code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function beginImmediateWithRetry(db: StorageDatabase, label: string): Promise<void> {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;

  for (;;) {
    try {
      db.exec('BEGIN IMMEDIATE');
      return;
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) {
        if (isBusyError(error)) {
          throw Object.assign(new Error(`Timed out waiting for storage lock: ${label}`), {
            code: 'STORAGE_LOCK_TIMEOUT',
          });
        }
        throw error;
      }
      await sleep(LOCK_RETRY_MS);
    }
  }
}

/**
 * Run a synchronous read against the database.
 *
 * A caller already inside a storage transaction reads through that transaction
 * so it sees its own uncommitted writes; every other caller uses the shared
 * read connection.
 *
 * Args:
 *   fn: Receives the connection and returns the result.
 *
 * Returns:
 *   Whatever `fn` returned.
 */
export async function runStorageRead<T>(fn: (db: StorageDatabase) => T): Promise<T> {
  const active = transactionStorage.getStore();
  if (active) {
    return fn(active.db);
  }
  const db = await getStorageDatabase();
  return fn(db);
}

/**
 * Run a synchronous, transactional write against the database.
 *
 * Writes are serialized per process and acquire SQLite's write lock with a
 * retry loop, so callers in the same process never block the event loop while
 * another transaction is waiting on I/O.
 *
 * Args:
 *   fn: Receives the transaction connection and returns the result.
 *
 * Returns:
 *   Whatever `fn` returned after the transaction commits.
 */
export async function runStorageWrite<T>(fn: (db: StorageDatabase) => T): Promise<T> {
  const active = transactionStorage.getStore();
  if (active) {
    return fn(active.db);
  }

  const release = await acquireProcessWriteLock();
  try {
    await getStorageDatabase();
    const db = getTransactionDb();
    await beginImmediateWithRetry(db, 'storage');
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction may already have been rolled back by SQLite.
      }
      throw error;
    }
  } finally {
    release();
  }
}

/**
 * Run an async read-modify-write cycle under one SQLite write transaction.
 *
 * Nested calls inside the same transaction reuse it, so storage helpers can
 * share one write lock without deadlocking.
 *
 * Args:
 *   fn: Work to run while the write lock is held; its result is returned.
 *   label: Lock name used in the timeout error message.
 *
 * Returns:
 *   Whatever `fn` returned after the transaction commits.
 */
export async function withStorageTransaction<T>(
  fn: () => T | Promise<T>,
  label: string = 'storage',
): Promise<T> {
  const active = transactionStorage.getStore();
  if (active) {
    return fn();
  }

  const release = await acquireProcessWriteLock();
  try {
    await getStorageDatabase();
    const db = getTransactionDb();
    await beginImmediateWithRetry(db, label);
    try {
      const result = await transactionStorage.run({ db }, fn);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction may already have been rolled back by SQLite.
      }
      throw error;
    }
  } finally {
    release();
  }
}

/**
 * Run a cross-process critical section under a database-backed lease instead
 * of a held write transaction.
 *
 * Acquiring and releasing the lease are short SQLite transactions; the lease
 * row itself carries an expiry so a crashed process does not leave the lock
 * stuck forever. The callback may await network calls without blocking other
 * database writers.
 *
 * Args:
 *   key: Lease name identifying the shared resource.
 *   fn: Work to run while the lease is held.
 *   options: Optional lease lifetime and acquisition timeout overrides.
 *
 * Returns:
 *   Whatever `fn` returned.
 */
export async function withStorageLease<T>(
  key: string,
  fn: () => Promise<T>,
  options: { ttlMs?: number; timeoutMs?: number } = {},
): Promise<T> {
  const owner = crypto.randomUUID();
  const ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
  const deadline = Date.now() + (options.timeoutMs ?? BUSY_TIMEOUT_MS);
  const selectLease = 'SELECT owner, expires_at FROM storage_locks WHERE key = ?';
  const upsertLease = `INSERT INTO storage_locks (key, owner, expires_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      owner = excluded.owner,
      expires_at = excluded.expires_at`;

  let acquired = false;
  while (!acquired) {
    acquired = await runStorageWrite((db) => {
      const now = Date.now();
      const existing = db.prepare(selectLease).get(key) as
        | { owner: string; expires_at: number }
        | undefined;
      if (existing && existing.expires_at > now) {
        return false;
      }
      db.prepare(upsertLease).run(key, owner, now + ttlMs);
      return true;
    });
    if (acquired) {
      break;
    }
    if (Date.now() >= deadline) {
      throw Object.assign(new Error(`Timed out waiting for storage lock: ${key}`), {
        code: 'STORAGE_LOCK_TIMEOUT',
      });
    }
    await sleep(LOCK_RETRY_MS);
  }

  try {
    return await fn();
  } finally {
    try {
      await runStorageWrite((db) => {
        db.prepare('DELETE FROM storage_locks WHERE key = ? AND owner = ?').run(key, owner);
      });
    } catch (error) {
      logger.error('[storage] Failed to release lease', error instanceof Error ? error.name : 'unknown');
    }
  }
}
