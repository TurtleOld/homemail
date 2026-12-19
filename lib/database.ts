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
const DATA_DIR_MODE = 0o700;
const DATABASE_FILE_MODE = 0o600;
const DATABASE_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;

interface TransactionContext {
  db: StorageDatabase;
}

interface DatabaseFileIdentity {
  dev: number;
  ino: number;
}

const transactionStorage = new AsyncLocalStorage<TransactionContext>();

let currentDataDir: string | null = null;
let readyPromise: Promise<StorageDatabase> | null = null;
let defaultDb: StorageDatabase | null = null;
let transactionDb: StorageDatabase | null = null;
let transactionDbIdentity: DatabaseFileIdentity | null = null;
let openIdentity: DatabaseFileIdentity | null = null;
let activeWriteTransactions = 0;
let transactionDbStale = false;
let transactionInvalidated = false;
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

/**
 * Read the device and inode identity of a file, or null when it is missing.
 *
 * Args:
 *   filePath: Path to stat.
 *
 * Returns:
 *   Current file identity, or null on stat failure.
 */
function readFileIdentity(filePath: string): DatabaseFileIdentity | null {
  try {
    const stats = fs.statSync(filePath);
    return { dev: stats.dev, ino: stats.ino };
  } catch {
    return null;
  }
}

function sameFileIdentity(
  left: DatabaseFileIdentity | null,
  right: DatabaseFileIdentity | null,
): boolean {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

/**
 * Create every table the HomeMail database needs and rebuild the contact
 * search mirror when it drifted out of sync with the source table.
 *
 * Args:
 *   db: Open database connection whose schema is prepared.
 */
export function createStorageSchema(
  db: StorageDatabase,
  options: { rebuildContactsFts?: boolean } = {},
): void {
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

  if (options.rebuildContactsFts || contactsFtsNeedsRebuild(db)) {
    const rebuild = (): void => {
      db.exec(`
        DELETE FROM contacts_fts;
        INSERT INTO contacts_fts (account_id, id, email, name)
        SELECT account_id, id, email_lower, COALESCE(name_lower, '') FROM contacts;
      `);
    };
    if (db.inTransaction) {
      rebuild();
    } else {
      db.transaction(rebuild)();
    }
  }
}

/**
 * Tell whether the contact search mirror differs from the source table,
 * including duplicate rows that keep the total count equal.
 *
 * Args:
 *   db: Open database connection whose contacts mirror is checked.
 *
 * Returns:
 *   True when the FTS mirror must be rebuilt from contacts.
 */
function contactsFtsNeedsRebuild(db: StorageDatabase): boolean {
  interface Row {
    accountId: string;
    id: string;
    email: string;
    name: string;
  }
  const contacts = db
    .prepare(
      `SELECT account_id AS accountId, id, email_lower AS email, COALESCE(name_lower, '') AS name
       FROM contacts
       ORDER BY account_id, id`,
    )
    .all() as Row[];
  const ftsRows = db
    .prepare(
      `SELECT account_id AS accountId, id, email, COALESCE(name, '') AS name
       FROM contacts_fts
       ORDER BY account_id, id`,
    )
    .all() as Row[];
  if (contacts.length !== ftsRows.length) {
    return true;
  }
  for (let index = 0; index < contacts.length; index += 1) {
    const contact = contacts[index];
    const fts = ftsRows[index];
    if (
      contact.accountId !== fts.accountId ||
      contact.id !== fts.id ||
      contact.email !== fts.email ||
      contact.name !== fts.name
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Reject a symbolic link before opening a database file or changing permissions.
 *
 * Args:
 *   filePath: Path of the file or directory.
 *   options: Set `missingOk` when the path may not exist yet.
 *
 * Raises:
 *   Error: The path is a symbolic link or cannot be inspected.
 */
function assertNoSymlinkTarget(
  filePath: string,
  options: { missingOk?: boolean } = {},
): void {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(filePath);
  } catch (error) {
    if (options.missingOk && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`Refusing to use a symlink: ${filePath}`);
  }
}

/**
 * Restrict a path to the expected owner-only mode and verify the result.
 *
 * Args:
 *   filePath: Path of the file or directory.
 *   mode: Expected permission bits.
 *   options: Set `missingOk` when the path may not exist yet.
 */
function ensureOwnerOnly(
  filePath: string,
  mode: number,
  options: { missingOk?: boolean } = {},
): void {
  let before: fs.Stats;
  try {
    before = fs.lstatSync(filePath);
  } catch (error) {
    if (options.missingOk && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  if (before.isSymbolicLink()) {
    throw new Error(`Refusing to use a symlink: ${filePath}`);
  }
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // The check below decides whether the path is still too wide.
  }
  const stats = fs.lstatSync(filePath);
  if (stats.isSymbolicLink()) {
    throw new Error(`Refusing to use a symlink: ${filePath}`);
  }
  const actual = stats.mode & 0o777;
  if (actual !== mode) {
    throw Object.assign(
      new Error(
        `Insecure permissions on ${filePath}: expected 0${mode.toString(8)}, got 0${actual.toString(8)}`,
      ),
      { code: 'STORAGE_INSECURE_PERMISSIONS' },
    );
  }
}

/**
 * Restrict the SQLite WAL and shared-memory sidecars to their owner.
 *
 * Args:
 *   dbPath: Path of the main database file.
 */
function tightenDatabaseSidecars(dbPath: string): void {
  for (const suffix of DATABASE_SIDECAR_SUFFIXES) {
    ensureOwnerOnly(`${dbPath}${suffix}`, DATABASE_FILE_MODE, { missingOk: true });
  }
}

function openConnection(dbPath: string, busyTimeoutMs: number): StorageDatabase {
  assertNoSymlinkTarget(dbPath, { missingOk: true });
  for (const suffix of DATABASE_SIDECAR_SUFFIXES) {
    assertNoSymlinkTarget(`${dbPath}${suffix}`, { missingOk: true });
  }
  const db = new Database(dbPath);
  try {
    // Tighten the main file before WAL mode creates its sidecars, and tighten
    // the sidecars explicitly for installs where an older run left them wide.
    ensureOwnerOnly(dbPath, DATABASE_FILE_MODE);
    if (busyTimeoutMs > 0) {
      // Switching journal mode needs the write lock, so the timeout has to be
      // in place first to wait for another process instead of failing at once.
      db.pragma('busy_timeout = 5000');
      db.pragma('journal_mode = WAL');
      tightenDatabaseSidecars(dbPath);
      db.pragma('synchronous = NORMAL');
    } else {
      // A synchronous busy timeout would block this process's event loop while
      // another connection holds the write lock; transaction writers retry
      // asynchronously instead.
      db.pragma('busy_timeout = 0');
      tightenDatabaseSidecars(dbPath);
    }
    db.pragma('foreign_keys = ON');
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Keep the permission error for the caller.
    }
    throw error;
  }
}

async function openAndMigrate(dataDir: string): Promise<StorageDatabase> {
  assertNoSymlinkTarget(dataDir, { missingOk: true });
  fs.mkdirSync(dataDir, { recursive: true, mode: DATA_DIR_MODE });
  ensureOwnerOnly(dataDir, DATA_DIR_MODE);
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

function connectionFileChanged(dataDir: string): boolean {
  if (!defaultDb) {
    return false;
  }
  return !sameFileIdentity(readFileIdentity(getDatabasePath(dataDir)), openIdentity);
}

/**
 * Close the writer connection after it is no longer used by a transaction.
 */
function closeTransactionDb(): void {
  try {
    transactionDb?.close();
  } catch {
    // Connection may already be closed.
  }
  transactionDb = null;
  transactionDbIdentity = null;
  transactionDbStale = false;
}

/**
 * Close cached connections and reset the open state for a fresh open.
 */
function closeConnections(): void {
  try {
    defaultDb?.close();
  } catch {
    // Connection may already be closed.
  }
  defaultDb = null;
  openIdentity = null;
  readyPromise = null;
  if (transactionDb) {
    // Closing a connection in the middle of a transaction would break the
    // caller still holding it; retire it once the transaction finishes.
    if (activeWriteTransactions > 0) {
      transactionDbStale = true;
      transactionInvalidated = true;
    } else {
      closeTransactionDb();
    }
  }
}

/**
 * Release one active write transaction and retire a stale writer connection
 * once no transaction holds it.
 */
function finishWriteTransaction(): void {
  activeWriteTransactions -= 1;
  if (activeWriteTransactions === 0) {
    if (transactionDbStale) {
      closeTransactionDb();
    }
    transactionInvalidated = false;
  }
}

/**
 * Abort a transaction whose database file was replaced while it stayed open.
 *
 * Raises:
 *   Error: The cached database generation no longer matches DATA_DIR.
 */
function assertTransactionValid(): void {
  const replaced = (): never => {
    transactionInvalidated = true;
    transactionDbStale = true;
    throw Object.assign(
      new Error('Storage transaction aborted: database file was replaced'),
      { code: 'STORAGE_DATABASE_REPLACED' },
    );
  };
  if (transactionInvalidated) {
    replaced();
  }
  const dbPath = getDatabasePath(currentDataDir ?? resolveDataDir());
  const currentIdentity = readFileIdentity(dbPath);
  if (!sameFileIdentity(currentIdentity, transactionDbIdentity)) {
    replaced();
  }
}

/**
 * Open the HomeMail database for the current DATA_DIR and run the one-time
 * legacy JSON migration before any reader or writer touches it.
 *
 * The cached connection is reopened when DATA_DIR changes or the database file
 * was removed/replaced underneath it, so a long-lived process does not keep
 * writing to an unlinked file. Concurrent callers during the first open share
 * one migration instead of closing and restarting each other.
 *
 * Returns:
 *   The shared read connection.
 */
export async function getStorageDatabase(): Promise<StorageDatabase> {
  const dataDir = resolveDataDir();

  if (currentDataDir !== dataDir) {
    if (currentDataDir !== null || defaultDb || transactionDb) {
      closeConnections();
    }
    currentDataDir = dataDir;
  } else if (!defaultDb && readyPromise) {
    return readyPromise;
  } else if (defaultDb && connectionFileChanged(dataDir)) {
    closeConnections();
  }

  if (!readyPromise) {
    const opening = openAndMigrate(dataDir)
      .then((db) => {
        defaultDb = db;
        openIdentity = readFileIdentity(getDatabasePath(dataDir));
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
    const dbPath = getDatabasePath();
    transactionDb = openConnection(dbPath, 0);
    transactionDbIdentity = readFileIdentity(dbPath);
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
    assertTransactionValid();
    return fn(active.db);
  }

  const release = await acquireProcessWriteLock();
  try {
    await getStorageDatabase();
    const db = getTransactionDb();
    activeWriteTransactions += 1;
    transactionInvalidated = false;
    try {
      await beginImmediateWithRetry(db, 'storage');
      try {
        const result = fn(db);
        assertTransactionValid();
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
      finishWriteTransaction();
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
    assertTransactionValid();
    return fn();
  }

  const release = await acquireProcessWriteLock();
  try {
    await getStorageDatabase();
    const db = getTransactionDb();
    activeWriteTransactions += 1;
    transactionInvalidated = false;
    try {
      await beginImmediateWithRetry(db, label);
      try {
        const result = await transactionStorage.run({ db }, fn);
        assertTransactionValid();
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
      finishWriteTransaction();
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
 * stuck forever. A heartbeat extends the expiry while the callback runs, so a
 * long operation does not lose its lease mid-flight. The callback may await
 * network calls without blocking other database writers.
 *
 * Args:
 *   key: Lease name identifying the shared resource.
 *   fn: Work to run while the lease is held.
 *   options: Optional lease lifetime and acquisition timeout overrides.
 *
 * Returns:
 *   Whatever `fn` returned.
 */
export interface StorageLease {
  readonly key: string;
  readonly owner: string;
  /** Verify this holder still owns the lease before the next external action. */
  assertHeld(): Promise<void>;
}

/**
 * Create the error raised after a lease was lost to another owner or expired.
 *
 * Args:
 *   key: Lease name.
 */
function leaseLostError(key: string): Error {
  return Object.assign(new Error(`Lost storage lease: ${key}`), {
    code: 'STORAGE_LEASE_LOST',
  });
}

export async function withStorageLease<T>(
  key: string,
  fn: (lease: StorageLease) => Promise<T>,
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

  let lostError: Error | null = null;
  let finished = false;
  let rejectLost!: (error: Error) => void;
  const lostPromise = new Promise<never>((_, reject) => {
    rejectLost = reject;
  });
  const markLost = (): void => {
    if (lostError || finished) {
      return;
    }
    lostError = leaseLostError(key);
    rejectLost(lostError);
  };
  const lease: StorageLease = {
    key,
    owner,
    assertHeld: async () => {
      if (lostError) {
        throw lostError;
      }
      const row = await runStorageRead(
        (db) =>
          db.prepare(selectLease).get(key) as { owner: string; expires_at: number } | undefined,
      );
      if (!row || row.owner !== owner || row.expires_at <= Date.now()) {
        markLost();
        throw lostError ?? leaseLostError(key);
      }
    },
  };

  const renewalIntervalMs = Math.max(5, Math.floor(ttlMs / 3));
  let renewing = false;
  const timer = setInterval(() => {
    if (renewing || finished) {
      return;
    }
    renewing = true;
    void runStorageWrite((db) =>
      db
        .prepare('UPDATE storage_locks SET expires_at = ? WHERE key = ? AND owner = ?')
        .run(Date.now() + ttlMs, key, owner)
        .changes,
    )
      .then((changes) => {
        if (changes === 0) {
          markLost();
        }
      })
      .catch((error) => {
        logger.error(
          '[storage] Failed to renew lease',
          error instanceof Error ? error.name : 'unknown',
        );
      })
      .finally(() => {
        renewing = false;
      });
  }, renewalIntervalMs);
  (timer as { unref?: () => void }).unref?.();

  const work = Promise.resolve().then(() => fn(lease));
  try {
    return await Promise.race([work, lostPromise]);
  } finally {
    finished = true;
    clearInterval(timer);
    try {
      await runStorageWrite((db) => {
        db.prepare('DELETE FROM storage_locks WHERE key = ? AND owner = ?').run(key, owner);
      });
    } catch (error) {
      logger.error('[storage] Failed to release lease', error instanceof Error ? error.name : 'unknown');
    }
  }
}
