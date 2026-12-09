import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { logger } from './logger';

const DATA_DIR = process.env.DATA_DIR || (process.env.NODE_ENV === 'production' ? '/app/data' : path.join(process.cwd(), 'data'));
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const CREDENTIALS_FILE = path.join(DATA_DIR, 'credentials.enc');

/**
 * Write data to a file atomically: write to a temp file, then rename.
 * Prevents partial-write corruption for security-critical files.
 *
 * The temp name carries a random UUID rather than a timestamp: two writes in
 * the same process during the same millisecond (two requests, or two calls in
 * one tick) would otherwise share a temp path, and one of them would rename the
 * other's half-written content into place.
 */
export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    await fs.writeFile(tmp, content, 'utf-8');
    await fs.rename(tmp, filePath);
  } catch (err) {
    // Best-effort cleanup of temp file on failure.
    try { await fs.unlink(tmp); } catch { /* ignore */ }
    throw err;
  }
}

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;

/**
 * Derive a 32-byte AES key from SESSION_SECRET using HKDF-SHA256.
 * The `context` string separates keys for different purposes so that
 * compromising one derived key does not compromise another.
 *
 * HKDF replaces the previous `scryptSync(secret, 'salt', 32)` which used
 * a hard-coded salt and produced the same key for all callers.
 */
function deriveKey(context: string): Buffer {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('SESSION_SECRET env var must be set and at least 32 characters long');
  }
  // HKDF: extract phase (HMAC-SHA256 with a fixed info salt)
  const prk = crypto.createHmac('sha256', 'mailclient-hkdf-salt-v1')
    .update(secret)
    .digest();
  // HKDF: expand phase — one block (32 bytes) with the context as info
  const okm = crypto.createHmac('sha256', prk)
    .update(`${context}\x01`)
    .digest();
  return okm; // 32 bytes — correct for AES-256
}

function getEncryptionKey(): Buffer {
  return deriveKey('storage-encryption-v1');
}

export function encryptData(data: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  
  const encrypted = Buffer.concat([
    cipher.update(data, 'utf8'),
    cipher.final()
  ]);
  
  const tag = cipher.getAuthTag();
  
  return Buffer.concat([
    iv,
    tag,
    encrypted
  ]).toString('base64url');
}

export function decryptData(encryptedData: string): string | null {
  try {
    const key = getEncryptionKey();
    const data = Buffer.from(encryptedData, 'base64url');
    
    if (data.length < IV_LENGTH + TAG_LENGTH) {
      return null;
    }
    
    const iv = data.subarray(0, IV_LENGTH);
    const tag = data.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
    const encrypted = data.subarray(IV_LENGTH + TAG_LENGTH);
    
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);
    
    const decrypted = Buffer.concat([
      decipher.update(encrypted),
      decipher.final()
    ]).toString('utf8');
    
    return decrypted;
  } catch (error) {
    return null;
  }
}

async function ensureDataDir(): Promise<void> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
  } catch (error) {
  }
}

export interface StoredSession {
  sessionId: string;
  accountId: string;
  email: string;
  expiresAt: number;
  cookieValue: string;
}

export interface StoredCredentials {
  accountId: string;
  email: string;
  password: string;
}

/** Lock key serializing every sessions.json read-modify-write cycle. */
const SESSIONS_LOCK_KEY = 'sessions';

let sessionsCache: Map<string, StoredSession> | null = null;
let sessionsCacheVersion = '';
let sessionsLoad: { version: string; promise: Promise<Map<string, StoredSession>> } | null = null;
let credentialsCache: Map<string, StoredCredentials> | null = null;

/**
 * Identify the current version of a storage file.
 *
 * The version combines mtime, inode and size: mtime alone misses two writes
 * that land in the same millisecond, and an atomic rename replaces the file
 * without changing its size, so the inode is what tells a replaced file apart
 * from the one a cache was built from.
 *
 * Args:
 *   filePath: File to identify.
 *
 * Returns:
 *   Opaque version string, or '' when the file does not exist.
 *
 * Raises:
 *   StorageReadError: The file exists but cannot be inspected. Reporting it as
 *     missing would let a caller treat existing data as absent and overwrite
 *     what it could not read.
 */
export async function fileVersion(filePath: string): Promise<string> {
  try {
    const stat = await fs.stat(filePath);
    return `${stat.mtimeMs}:${stat.ino}:${stat.size}`;
  } catch (error) {
    const code = filesystemErrorCode(error);
    if (code === 'ENOENT') {
      return '';
    }
    failStorageRead(path.basename(filePath), code, error);
  }
}

/**
 * Read the version of a file that was just written.
 *
 * Args:
 *   filePath: File that was written successfully.
 *
 * Returns:
 *   File version, or '' when it cannot be inspected. A failed stat here must
 *   not turn a durable write into an error for the caller: the data is on disk,
 *   only the cache cannot say which version it holds.
 */
export async function writtenFileVersion(filePath: string): Promise<string> {
  try {
    return await fileVersion(filePath);
  } catch {
    return '';
  }
}

/**
 * Read sessions.json, keeping only unexpired sessions.
 *
 * Returns:
 *   The live sessions, plus whether expired records were found so the caller
 *   can schedule the cleanup write.
 *
 * Raises:
 *   StorageReadError: The file exists but cannot be read or parsed.
 */
async function readSessionsFile(): Promise<{
  sessions: Map<string, StoredSession>;
  expired: boolean;
}> {
  const sessions = new Map<string, StoredSession>();

  let data: string;
  try {
    data = await fs.readFile(SESSIONS_FILE, 'utf-8');
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') {
      return { sessions, expired: false };
    }
    // Swallowing this would hand every caller an empty map — a 401 for a valid
    // session — and let the next save overwrite the sessions it never read.
    failStorageRead(SESSIONS_LOCK_KEY, filesystemErrorCode(error), error);
  }

  let parsed: Record<string, StoredSession>;
  try {
    parsed = JSON.parse(data) as Record<string, StoredSession>;
  } catch (error) {
    failStorageRead(SESSIONS_LOCK_KEY, 'INVALID_JSON', error);
  }

  const now = Date.now();
  let expired = false;
  for (const [sessionId, session] of Object.entries(parsed)) {
    if (session.expiresAt > now) {
      sessions.set(sessionId, session);
    } else {
      expired = true;
    }
  }

  return { sessions, expired };
}

/**
 * Write sessions to disk.
 *
 * Args:
 *   sessions: Sessions to persist; expired records are dropped on the way out.
 *
 * Returns:
 *   Version of the file after the write.
 */
async function writeSessionsFile(sessions: Map<string, StoredSession>): Promise<string> {
  await ensureDataDir();
  const now = Date.now();
  const validSessions: Record<string, StoredSession> = {};

  for (const [sessionId, session] of sessions.entries()) {
    if (session.expiresAt > now) {
      validSessions[sessionId] = session;
    }
  }

  await atomicWriteFile(SESSIONS_FILE, JSON.stringify(validSessions, null, 2));
  return writtenFileVersion(SESSIONS_FILE);
}

/**
 * Run a read-modify-write cycle on sessions.json under the storage lock.
 *
 * The file is re-read inside the lock instead of taking the cache: another
 * worker may have saved a session since this process last looked, and writing
 * the cached map would drop it.
 *
 * Args:
 *   mutate: Applies the change to the freshly read sessions; the return value
 *     is passed through to the caller.
 *
 * Returns:
 *   Whatever `mutate` returned.
 */
async function mutateSessions<T>(
  mutate: (sessions: Map<string, StoredSession>) => T
): Promise<T> {
  return withStorageLock(SESSIONS_LOCK_KEY, async () => {
    const { sessions } = await readSessionsFile();
    const result = mutate(sessions);

    // The change is written from the local map and published to the cache only
    // after the write succeeds: a failed write must leave every reader with
    // what is still on disk.
    const version = await writeSessionsFile(sessions);
    if (version === '') {
      // Written, but the file cannot be inspected: drop the cache so the next
      // read reloads instead of trusting a version it cannot verify.
      sessionsCache = null;
      sessionsCacheVersion = '';
    } else {
      sessionsCache = sessions;
      sessionsCacheVersion = version;
    }
    return result;
  });
}

/**
 * Drop expired records in place and return the same map.
 *
 * Args:
 *   sessions: Sessions read from disk, possibly holding expired records.
 *
 * Returns:
 *   The same map, without the expired records.
 */
function pruneExpiredSessions(
  sessions: Map<string, StoredSession>
): Map<string, StoredSession> {
  const now = Date.now();
  for (const [sessionId, session] of sessions.entries()) {
    if (session.expiresAt <= now) {
      sessions.delete(sessionId);
    }
  }
  return sessions;
}

/**
 * Fill the cache from disk and return it.
 *
 * Args:
 *   version: File version observed before the read.
 *
 * Returns:
 *   The sessions read from disk.
 */
async function readSessions(version: string): Promise<Map<string, StoredSession>> {
  const { sessions, expired } = await readSessionsFile();
  if (expired) {
    // Cleaning the file is a write, so it takes the same lock as every other
    // write and re-reads there: rewriting this map directly could drop a
    // session another worker saved between our read and our write.
    return mutateSessions(pruneExpiredSessions);
  }

  // Adopt the cache only if the file did not change while it was read, so a
  // slower reader cannot publish an older version over a newer one.
  if ((await fileVersion(SESSIONS_FILE)) === version) {
    sessionsCache = sessions;
    sessionsCacheVersion = version;
  }
  return sessions;
}

export async function loadSessions(): Promise<Map<string, StoredSession>> {
  // In production Next.js runs multiple worker processes, each with its own
  // module-level cache. To keep them consistent without Redis, we stat the
  // sessions file on every call and reload if another worker has written a new
  // version. The stat syscall is cheap.
  const version = await fileVersion(SESSIONS_FILE);
  if (sessionsCache !== null && version === sessionsCacheVersion) {
    return sessionsCache;
  }

  // Callers that observed the same version share one read; a caller that saw a
  // newer file starts its own. Publishing the cache while it was still filling
  // handed callers an empty map, which reads as "no such session".
  if (sessionsLoad?.version !== version) {
    const promise = readSessions(version).finally(() => {
      if (sessionsLoad?.promise === promise) {
        sessionsLoad = null;
      }
    });
    sessionsLoad = { version, promise };
  }

  return sessionsLoad.promise;
}

export async function getSessionByCookie(cookieValue: string): Promise<StoredSession | null> {
  const sessions = await loadSessions();
  for (const session of sessions.values()) {
    if (session.cookieValue === cookieValue) {
      if (session.expiresAt > Date.now()) {
        return session;
      }
    }
  }
  return null;
}

export async function saveSession(session: StoredSession): Promise<void> {
  await mutateSessions((sessions) => sessions.set(session.sessionId, session));
}

export async function deleteSession(sessionId: string): Promise<void> {
  await mutateSessions((sessions) => sessions.delete(sessionId));
}

/**
 * Replace one stored session, unless another request has deleted it.
 *
 * The read, the presence check and the write share one lock, so a logout that
 * lands while a request renews its session cannot be undone by the renewal.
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
  update: (session: StoredSession) => StoredSession
): Promise<StoredSession | null> {
  return mutateSessions((sessions) => {
    const current = sessions.get(sessionId);
    if (!current) {
      return null;
    }

    const next = update(current);
    sessions.set(sessionId, next);
    return next;
  });
}

/**
 * Count the live (non-expired) sessions belonging to an account.
 *
 * The OAuth token is stored once per account and shared by every session of
 * that account, so callers need to know whether any other device still relies
 * on it. Expiry is re-checked here because `loadSessions` only filters at load
 * time and the cache may still hold sessions that expired since.
 */
export async function countAccountSessions(accountId: string): Promise<number> {
  const sessions = await loadSessions();
  const now = Date.now();
  let count = 0;

  for (const session of sessions.values()) {
    if (session.accountId === accountId && session.expiresAt > now) {
      count++;
    }
  }

  return count;
}

export async function loadCredentials(): Promise<Map<string, StoredCredentials>> {
  if (credentialsCache !== null) {
    return credentialsCache;
  }

  await ensureDataDir();
  credentialsCache = new Map();

  try {
    const encryptedData = await fs.readFile(CREDENTIALS_FILE, 'utf-8');
    const decryptedData = decryptData(encryptedData);
    
    if (decryptedData) {
      const credentials = JSON.parse(decryptedData) as Record<string, StoredCredentials>;
      for (const [accountId, creds] of Object.entries(credentials)) {
        credentialsCache.set(accountId, creds);
      }
    }
  } catch (error) {
  }

  return credentialsCache;
}

export async function saveCredentials(): Promise<void> {
  if (credentialsCache === null) {
    return;
  }

  await ensureDataDir();
  const credentialsObj: Record<string, StoredCredentials> = {};
  
  for (const [accountId, creds] of credentialsCache.entries()) {
    credentialsObj[accountId] = creds;
  }

  const jsonData = JSON.stringify(credentialsObj);
  const encryptedData = encryptData(jsonData);
  await atomicWriteFile(CREDENTIALS_FILE, encryptedData);
}

export async function getCredentials(accountId: string): Promise<StoredCredentials | null> {
  const credentials = await loadCredentials();
  return credentials.get(accountId) || null;
}

export async function setCredentials(accountId: string, email: string, password: string): Promise<void> {
  const credentials = await loadCredentials();
  credentials.set(accountId, { accountId, email, password });
  await saveCredentials();
}

/**
 * Whitelist pattern for storage keys: alphanumeric, hyphens, underscores, colons,
 * `@`, `.` and `+`. These are required because callers key storage by account
 * identifiers that are real email addresses (e.g. `messageLabels:admin@rem.ru`),
 * and `+` is valid in an email local part (e.g. `user+home@example.org`).
 * `..` is rejected explicitly below since a lone `.` is otherwise permitted.
 *
 * The pre-2026-03 implementation only replaced `:` with `_` and applied no
 * validation, so `@`, `.` and `+` were already passed through into existing
 * on-disk filenames unescaped. Widening the whitelist (rather than changing
 * the filename encoding below) keeps this validation compatible with any
 * files created before that hardening.
 */
const STORAGE_KEY_RE = /^[a-zA-Z0-9_\-:@.+]{1,256}$/;

/**
 * Convert a storage key to an absolute file path that is guaranteed to stay
 * inside DATA_DIR.  Throws a SecurityError-style Error if the key is invalid.
 */
function storageKeyToPath(key: string): string {
  if (!STORAGE_KEY_RE.test(key) || key.includes('..')) {
    throw Object.assign(new Error('Invalid storage key'), { code: 'SECURITY_INVALID_KEY' });
  }
  // Colons → underscores (filesystem-safe); `@` and `.` pass through unchanged
  // to match the on-disk filenames this validation predates.
  const filename = `${key.replace(/:/g, '_')}.json`;
  const resolved = path.resolve(DATA_DIR, filename);
  // Must stay inside DATA_DIR (path.resolve already normalises .. etc.)
  if (!resolved.startsWith(path.resolve(DATA_DIR) + path.sep) &&
      resolved !== path.resolve(DATA_DIR)) {
    throw Object.assign(new Error('Storage key resolves outside data directory'), { code: 'SECURITY_PATH_TRAVERSAL' });
  }
  return resolved;
}

const STORAGE_LOCK_TIMEOUT_MS = 5_000;
const STORAGE_LOCK_RETRY_MS = 10;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface StorageLock {
  path: string;
  token: string;
}

/**
 * Create a file exclusively and write its owner token into it.
 *
 * Exclusive creation (`wx`) is atomic at the operating system level, so only
 * one process can own the file at a time. Returns null when the path already
 * exists. A file that could not be written is removed instead of being left
 * behind as an unreadable lock.
 */
async function createExclusiveFile(filePath: string, token: string): Promise<string | null> {
  let handle;
  try {
    handle = await fs.open(filePath, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return null;
    }
    throw error;
  }

  try {
    await handle.writeFile(token, 'utf-8');
    return token;
  } catch (error) {
    await fs.unlink(filePath).catch(() => {});
    throw error;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Remove a file only if it still contains this caller's token.
 *
 * Reading the owner before unlinking prevents a slow transaction from
 * deleting a lock that a newer owner has already created at the same path.
 */
async function releaseTokenFile(filePath: string, token: string): Promise<void> {
  try {
    const owner = await fs.readFile(filePath, 'utf-8');
    if (owner === token) {
      await fs.unlink(filePath);
    }
  } catch {
    // Already gone.
  }
}

/**
 * Create the lock file for one storage key.
 *
 * Any number of processes that share DATA_DIR contend for the same file.
 * When another owner holds it, waiting continues until the deadline and then
 * fails with STORAGE_LOCK_TIMEOUT; a stale lock is never removed
 * automatically. Age or a recorded PID cannot prove that the owner is gone
 * (a live process may be paused in filesystem I/O, and PIDs are reused), so
 * an operator removes a stale lock only after confirming that its owner no
 * longer runs.
 */
async function acquireStorageLock(key: string, deadline: number): Promise<StorageLock> {
  const lockPath = `${storageKeyToPath(key)}.lock`;
  const token = `${process.pid}:${crypto.randomUUID()}`;

  for (;;) {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    if ((await createExclusiveFile(lockPath, token)) !== null) {
      return { path: lockPath, token };
    }

    if (Date.now() >= deadline) {
      throw Object.assign(new Error(`Timed out waiting for storage lock: ${key}`), {
        code: 'STORAGE_LOCK_TIMEOUT',
      });
    }

    await sleep(STORAGE_LOCK_RETRY_MS);
  }
}

/**
 * Run a read-modify-write cycle on one or more storage keys under exclusive
 * locks, so concurrent requests cannot overwrite each other's changes.
 *
 * Locks are files in DATA_DIR, so the guarantee covers every process that
 * shares that directory on one host (Next.js worker processes and cron
 * scripts). A lock is released in the same call that took it; a crash leaves
 * the file behind and requires manual removal. Shared DATA_DIR across hosts
 * or containers with independent filesystems is out of scope.
 *
 * Keys are locked in sorted order to avoid deadlocks between transactions
 * that touch the same pair of collections. The cycle body must do its reads
 * and writes through this module.
 */
export async function withStorageLock<T>(
  keys: string | string[],
  fn: () => Promise<T>
): Promise<T> {
  const orderedKeys = [...new Set(Array.isArray(keys) ? keys : [keys])].sort();
  const deadline = Date.now() + STORAGE_LOCK_TIMEOUT_MS;
  const held: StorageLock[] = [];

  try {
    for (const key of orderedKeys) {
      held.push(await acquireStorageLock(key, deadline));
    }
    return await fn();
  } finally {
    await Promise.all(held.reverse().map((lock) => releaseTokenFile(lock.path, lock.token)));
  }
}

/**
 * Raised when a storage file exists but cannot be read or decoded.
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

function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * Log a sanitized diagnostic and abort the operation.
 *
 * Returning `defaultValue` on a corrupt or unreadable file would let the next
 * write replace data the process never managed to read.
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
  await ensureDataDir();
  const filePath = storageKeyToPath(key);

  let data: string;
  try {
    data = await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') return defaultValue;
    failStorageRead(key, filesystemErrorCode(error), error);
  }

  try {
    return JSON.parse(data) as T;
  } catch (error) {
    failStorageRead(key, undefined, error);
  }
}

export async function writeStorage<T>(key: string, value: T): Promise<void> {
  await ensureDataDir();
  const filePath = storageKeyToPath(key);
  await atomicWriteFile(filePath, JSON.stringify(value, null, 2));
}

/**
 * Resolve the file a storage key is stored in.
 *
 * Exposed for the stores that migrate data written to a hard-coded path before
 * they honoured DATA_DIR: they need the canonical path to compare against the
 * legacy one and to check whether the slot already exists.
 *
 * Args:
 *   key: Storage key.
 *
 * Returns:
 *   Absolute path of the slot inside DATA_DIR.
 */
export function storageFilePath(key: string): string {
  return storageKeyToPath(key);
}

/**
 * Read an encrypted JSON storage slot.
 *
 * The file is a base64url-encoded AES-256-GCM blob (same format as
 * encryptData/decryptData). A decryption or parse failure leaves the file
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
  await ensureDataDir();
  const filePath = storageKeyToPath(key);

  let encryptedData: string;
  try {
    encryptedData = await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') return defaultValue;
    failStorageRead(key, filesystemErrorCode(error), error);
  }

  const decrypted = decryptData(encryptedData.trim());
  if (!decrypted) failStorageRead(key, 'DECRYPT_FAILED');

  try {
    return JSON.parse(decrypted) as T;
  } catch (error) {
    failStorageRead(key, 'INVALID_JSON', error);
  }
}

/**
 * Write an encrypted storage slot.
 * Data is JSON-serialised then AES-256-GCM encrypted before writing.
 */
export async function writeEncryptedStorage<T>(key: string, value: T): Promise<void> {
  await ensureDataDir();
  const filePath = storageKeyToPath(key);
  const encrypted = encryptData(JSON.stringify(value));
  await atomicWriteFile(filePath, encrypted);
}
