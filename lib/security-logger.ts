import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { logger } from './logger';
import { getClientIp } from './client-ip';

export type SecurityEventType =
  | 'login_failed'
  | 'login_success'
  | 'session_created'
  | 'session_invalidated'
  | 'session_hijack_attempt'
  | 'rate_limit_exceeded'
  | 'csrf_violation'
  | 'suspicious_activity'
  | 'unauthorized_access'
  | 'password_change'
  | 'account_locked'
  | 'ip_blocked'
  | 'file_access_denied'
  | 'ssrf_attempt'
  | 'path_traversal_attempt'
  | 'csp_violation';

export interface SecurityEvent {
  timestamp: string;
  type: SecurityEventType;
  severity: 'low' | 'medium' | 'high' | 'critical';
  ip?: string;
  userAgent?: string;
  userId?: string;
  email?: string;
  accountId?: string;
  details: Record<string, unknown>;
  requestId?: string;
}

const LOG_DIR =
  process.env.SECURITY_LOG_DIR || path.join(process.env.DATA_DIR || 'data', 'security-logs');
const MAX_LOG_FILE_SIZE = 10 * 1024 * 1024;
const MAX_LOG_FILES = 10;
const ROTATION_INTERVAL = 24 * 60 * 60 * 1000;
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_USER_AGENT_LENGTH = 512;
const MAX_PENDING_WRITES = 1000;

let currentLogFile: string | null = null;
let lastRotationTime = Date.now();
let fileLoggingDisabled = false;
let writeQueue: Promise<void> = Promise.resolve();
let pendingWrites = 0;

/**
 * Serializes file log writes in this process so concurrent events cannot race
 * through the rotation check and lose an entry.
 *
 * Args:
 *   task: File operation to run after prior queued writes.
 *
 * Returns:
 *   Promise that settles when the queued task finishes.
 */
function serializeLogWrite(task: () => Promise<void>): Promise<void> {
  const run = writeQueue.then(task);
  writeQueue = run.catch(() => undefined);
  return run;
}

function emitToConsole(event: SecurityEvent): void {
  if (event.severity === 'critical' || event.severity === 'high') {
    logger.error(`[SecurityEvent] ${event.type}:`, event);
  } else if (event.severity === 'medium') {
    logger.warn(`[SecurityEvent] ${event.type}:`, event);
  } else {
    logger.info(`[SecurityEvent] ${event.type}:`, event);
  }
}

/**
 * Restricts a log path to owner-only access without failing the operation.
 *
 * A pre-existing path owned by another user, or a filesystem without POSIX
 * modes, cannot be tightened here; logging still proceeds.
 *
 * Args:
 *   target: Path of the directory or log file.
 *   mode: Permission bits to apply.
 */
async function restrictPermissions(target: string, mode: number): Promise<void> {
  try {
    await fs.chmod(target, mode);
  } catch {
    // Permissions are best effort on filesystems that do not expose POSIX modes.
  }
}

async function ensureLogDir(): Promise<void> {
  try {
    await fs.mkdir(LOG_DIR, { recursive: true, mode: 0o700 });
    await restrictPermissions(LOG_DIR, 0o700);
  } catch (error) {
    logger.error('[SecurityLogger] Failed to create log directory:', error);
  }
}

function getLogFileName(): string {
  const date = new Date().toISOString().split('T')[0];
  return path.join(LOG_DIR, `security-${date}.jsonl`);
}

async function rotateLogs(): Promise<void> {
  const now = Date.now();
  if (now - lastRotationTime < ROTATION_INTERVAL) {
    return;
  }

  try {
    const files = await fs.readdir(LOG_DIR);
    const entries = await Promise.all(
      files
        .filter((f) => f.startsWith('security-') && f.endsWith('.jsonl'))
        .map(async (f) => {
          const filePath = path.join(LOG_DIR, f);
          try {
            const stats = await fs.stat(filePath);
            return { name: f, path: filePath, mtime: stats.mtime.getTime(), size: stats.size };
          } catch {
            return null;
          }
        })
    );
    const logFiles = entries.filter(
      (entry): entry is { name: string; path: string; mtime: number; size: number } => entry !== null
    );

    logFiles.sort((a, b) => b.mtime - a.mtime);

    const keptFiles = logFiles.slice(0, MAX_LOG_FILES);

    for (const file of logFiles.slice(MAX_LOG_FILES)) {
      try {
        await fs.unlink(file.path);
        logger.info(`[SecurityLogger] Deleted old log file: ${file.name}`);
      } catch (error) {
        logger.error(`[SecurityLogger] Failed to delete log file ${file.name}:`, error);
      }
    }

    for (const file of keptFiles) {
      try {
        if (file.size > MAX_LOG_FILE_SIZE) {
          const archiveName = file.name.replace('.jsonl', `-${Date.now()}.jsonl`);
          const archivePath = path.join(LOG_DIR, archiveName);
          await fs.rename(file.path, archivePath);
          await restrictPermissions(archivePath, 0o600);
          logger.info(`[SecurityLogger] Rotated large log file: ${file.name} -> ${archiveName}`);
        } else {
          await restrictPermissions(file.path, 0o600);
        }
      } catch (error) {
        logger.error(`[SecurityLogger] Failed to check/rotate log file ${file.name}:`, error);
      }
    }

    lastRotationTime = now;
  } catch (error) {
    logger.error('[SecurityLogger] Failed to rotate logs:', error);
  }
}

/**
 * Deletes the oldest security log files beyond a retention limit.
 *
 * Args:
 *   maxFiles: Maximum number of log files to keep.
 *   protectedName: Archive created by the current rotation, never deleted.
 */
async function pruneOldLogFiles(maxFiles: number, protectedName?: string): Promise<void> {
  try {
    const files = await fs.readdir(LOG_DIR);
    const entries = await Promise.all(
      files
        .filter((name) => name.startsWith('security-') && name.endsWith('.jsonl'))
        .map(async (name) => {
          const filePath = path.join(LOG_DIR, name);
          try {
            const stats = await fs.stat(filePath);
            return { name, path: filePath, mtime: stats.mtime.getTime() };
          } catch {
            return null;
          }
        })
    );
    const logFiles = entries
      .filter((entry): entry is { name: string; path: string; mtime: number } => entry !== null)
      .sort((a, b) => b.mtime - a.mtime);

    if (protectedName) {
      const index = logFiles.findIndex((file) => file.name === protectedName);
      if (index > 0) {
        const [protectedFile] = logFiles.splice(index, 1);
        logFiles.unshift(protectedFile);
      }
    }

    for (const file of logFiles.slice(maxFiles)) {
      try {
        await fs.unlink(file.path);
        logger.info(`[SecurityLogger] Deleted old log file: ${file.name}`);
      } catch (error) {
        logger.error(`[SecurityLogger] Failed to delete log file ${file.name}:`, error);
      }
    }
  } catch (error) {
    logger.error('[SecurityLogger] Failed to prune old log files:', error);
  }
}

/**
 * Rotates the active log file when the next entry would push it over the size
 * limit.
 *
 * Args:
 *   logFile: Path of the active daily log file.
 *   incomingBytes: Size of the line about to be appended.
 */
async function rotateOversizedLogFile(logFile: string, incomingBytes: number): Promise<void> {
  let size: number;
  try {
    size = (await fs.stat(logFile)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }

  if (size + incomingBytes <= MAX_LOG_FILE_SIZE) return;

  const archiveName = path
    .basename(logFile)
    .replace('.jsonl', `-${Date.now()}-${crypto.randomUUID()}.jsonl`);
  const archivePath = path.join(LOG_DIR, archiveName);
  await fs.rename(logFile, archivePath);
  await restrictPermissions(archivePath, 0o600);
  logger.info(`[SecurityLogger] Rotated large log file: ${path.basename(logFile)} -> ${archiveName}`);
  // Keep one slot for the daily file the upcoming append recreates.
  await pruneOldLogFiles(Math.max(1, MAX_LOG_FILES - 1), archiveName);
}

async function writeLogEntry(event: SecurityEvent): Promise<void> {
  try {
    if (fileLoggingDisabled) {
      emitToConsole(event);
      return;
    }

    // A stalled disk must not let a flood of rejected requests grow memory.
    if (pendingWrites >= MAX_PENDING_WRITES) {
      emitToConsole(event);
      return;
    }

    pendingWrites += 1;
    try {
      await serializeLogWrite(async () => {
        if (fileLoggingDisabled) return;

        await ensureLogDir();
        await rotateLogs();

        const logFile = getLogFileName();
        const logLine = JSON.stringify(event) + '\n';
        await rotateOversizedLogFile(logFile, Buffer.byteLength(logLine, 'utf8'));

        await fs.appendFile(logFile, logLine, { encoding: 'utf-8', mode: 0o600 });
        await restrictPermissions(logFile, 0o600);
      });
    } finally {
      pendingWrites -= 1;
    }

    emitToConsole(event);
  } catch (error) {
    const code =
      typeof error === 'object' && error && 'code' in error
        ? String((error as { code?: string }).code)
        : undefined;
    if (code === 'EACCES' || code === 'EPERM') {
      fileLoggingDisabled = true;
      logger.warn(
        '[SecurityLogger] File logging disabled due to permissions; falling back to console output'
      );
      emitToConsole(event);
      return;
    }

    logger.error('[SecurityLogger] Failed to write log entry:', error);
  }
}

/**
 * Test-only helper that runs one rotation cycle regardless of the interval.
 */
export async function __rotateSecurityLogsForTests(): Promise<void> {
  lastRotationTime = 0;
  await serializeLogWrite(() => rotateLogs());
}

/**
 * Reads the User-Agent header, capped to the size the log accepts.
 *
 * Args:
 *   request: Incoming request.
 *
 * Returns:
 *   The header value, or `'unknown'` when it was absent.
 */
function getUserAgent(request: Request): string {
  return (request.headers.get('user-agent') || 'unknown').slice(0, MAX_USER_AGENT_LENGTH);
}

/**
 * Uses the client flow id when present, capped to the size the log accepts.
 *
 * Args:
 *   request: Incoming request.
 *
 * Returns:
 *   The flow id, or a fresh random id when the header was absent.
 */
function getRequestId(request: Request): string {
  const flowId = request.headers.get('x-auth-flow-id')?.trim();
  return flowId ? flowId.slice(0, MAX_REQUEST_ID_LENGTH) : crypto.randomUUID();
}

export class SecurityLogger {
  static logEvent(
    type: SecurityEventType,
    severity: SecurityEvent['severity'],
    request: Request,
    details: Record<string, unknown> = {},
    userId?: string,
    email?: string,
    accountId?: string
  ): void {
    // We propagate a stable request/flow id from the client where possible.
    // This allows correlating multiple /api/auth/* calls within one login flow.
    const requestId = getRequestId(request);

    const event: SecurityEvent = {
      timestamp: new Date().toISOString(),
      type,
      severity,
      ip: getClientIp(request),
      userAgent: getUserAgent(request),
      userId,
      email,
      accountId,
      details,
      requestId,
    };

    writeLogEntry(event).catch((error) => {
      logger.error('[SecurityLogger] Failed to log event:', error);
    });
  }

  static logLoginFailed(request: Request, email: string, reason: string): void {
    this.logEvent('login_failed', 'medium', request, { reason }, undefined, email);
  }

  static logLoginSuccess(request: Request, email: string, accountId: string): void {
    this.logEvent('login_success', 'low', request, {}, undefined, email, accountId);
  }

  static logRateLimitExceeded(request: Request, identifier: string, type: string): void {
    this.logEvent('rate_limit_exceeded', 'medium', request, { identifier, type });
  }

  /**
   * Use when we reject a request with 429 to have actionable telemetry.
   */
  static logRateLimitRejected(
    request: Request,
    identifier: string,
    type: string,
    reason: string,
    details: Record<string, unknown> = {}
  ): void {
    this.logEvent('rate_limit_exceeded', 'medium', request, {
      identifier,
      type,
      reason,
      ...details,
    });
  }

  static logCsrfViolation(request: Request, details: Record<string, unknown> = {}): void {
    this.logEvent('csrf_violation', 'high', request, details);
  }

  /**
   * Records a Content-Security-Policy violation report.
   *
   * Args:
   *   request: Request that carried the report.
   *   details: Normalized fields of the report.
   */
  static logCspViolation(request: Request, details: Record<string, unknown> = {}): void {
    this.logEvent('csp_violation', 'low', request, details);
  }

  static logSuspiciousActivity(
    request: Request,
    activity: string,
    details: Record<string, unknown> = {}
  ): void {
    this.logEvent('suspicious_activity', 'high', request, { activity, ...details });
  }

  static logUnauthorizedAccess(
    request: Request,
    resource: string,
    details: Record<string, unknown> = {}
  ): void {
    this.logEvent('unauthorized_access', 'high', request, { resource, ...details });
  }

  static logSessionCreated(request: Request, userId: string, accountId: string): void {
    this.logEvent('session_created', 'low', request, {}, userId, undefined, accountId);
  }

  static logSessionInvalidated(request: Request, userId: string, reason: string): void {
    this.logEvent('session_invalidated', 'medium', request, { reason }, userId);
  }

  static logSessionHijackAttempt(
    request: Request,
    userId: string,
    details: Record<string, unknown> = {}
  ): void {
    this.logEvent('session_hijack_attempt', 'critical', request, details, userId);
  }

  static logIpBlocked(request: Request, reason: string, duration?: number): void {
    this.logEvent('ip_blocked', 'high', request, { reason, duration });
  }

  static logFileAccessDenied(request: Request, filePath: string, reason: string): void {
    this.logEvent('file_access_denied', 'medium', request, { filePath, reason });
  }

  static logSsrfAttempt(
    request: Request,
    url: string,
    details: Record<string, unknown> = {}
  ): void {
    this.logEvent('ssrf_attempt', 'critical', request, { url, ...details });
  }

  static logPathTraversalAttempt(
    request: Request,
    path: string,
    details: Record<string, unknown> = {}
  ): void {
    this.logEvent('path_traversal_attempt', 'high', request, { path, ...details });
  }

  static async getRecentEvents(
    limit: number = 100,
    type?: SecurityEventType,
    severity?: SecurityEvent['severity']
  ): Promise<SecurityEvent[]> {
    try {
      await ensureLogDir();
      const logFile = getLogFileName();

      try {
        const content = await fs.readFile(logFile, 'utf-8');
        const lines = content.trim().split('\n').filter(Boolean);
        const events: SecurityEvent[] = lines
          .map((line) => {
            try {
              return JSON.parse(line) as SecurityEvent;
            } catch {
              return null;
            }
          })
          .filter((e): e is SecurityEvent => e !== null)
          .filter((e) => !type || e.type === type)
          .filter((e) => !severity || e.severity === severity)
          .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
          .slice(0, limit);

        return events;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.error('[SecurityLogger] Failed to read log file:', error);
        }
        return [];
      }
    } catch (error) {
      logger.error('[SecurityLogger] Failed to get recent events:', error);
      return [];
    }
  }
}
