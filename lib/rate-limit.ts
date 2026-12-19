import { RATE_LIMITS, isIpWhitelisted, isIpBlacklisted, type RateLimitConfig } from './rate-limit-config';
import { SecurityLogger } from './security-logger';
import { getClientIp } from './client-ip';

interface RateLimitEntry {
  count: number;
  resetAt: number;
  blockedUntil?: number;
  violations: number;
}

const rateLimitStore = new Map<string, RateLimitEntry>();
const MAX_RATE_LIMIT_ENTRIES = 10_000;
const PRUNE_INTERVAL_MS = 60_000;
let lastPruneAt = 0;

function getRateLimitKey(identifier: string, type: string): string {
  return `${type}:${identifier}`;
}

/**
 * Drops buckets whose window has already expired.
 *
 * Args:
 *   now: Current timestamp used to compare against each window end.
 */
function pruneExpiredEntries(now: number): void {
  for (const [key, entry] of rateLimitStore.entries()) {
    if (entry.resetAt < now) {
      rateLimitStore.delete(key);
    }
  }
  lastPruneAt = now;
}

/**
 * Drops expired buckets at most once per prune interval so a burst of new keys
 * cannot make every request walk the whole store.
 *
 * Args:
 *   now: Current timestamp.
 */
function pruneExpiredEntriesIfDue(now: number): void {
  if (now - lastPruneAt >= PRUNE_INTERVAL_MS) {
    pruneExpiredEntries(now);
  }
}

/**
 * Checks whether a new bucket can be stored without dropping an active quota.
 *
 * Args:
 *   now: Current timestamp used for occasional expired-entry cleanup.
 *
 * Returns:
 *   True when a new key fits; false when the store stays full.
 */
function hasRoomForEntry(now: number): boolean {
  if (rateLimitStore.size < MAX_RATE_LIMIT_ENTRIES) {
    return true;
  }

  pruneExpiredEntriesIfDue(now);
  return rateLimitStore.size < MAX_RATE_LIMIT_ENTRIES;
}

type RateLimitResult = { allowed: boolean; remaining: number; resetAt: number; blockedUntil?: number };

function evaluateRateLimit(
  identifier: string,
  type: string,
  request: Request | undefined,
  ip?: string
): RateLimitResult {
  const clientIp = ip ?? (request ? getClientIp(request) : identifier);
  if (isIpWhitelisted(clientIp)) {
    return {
      allowed: true,
      remaining: Infinity,
      resetAt: Date.now() + 60000,
    };
  }

  if (isIpBlacklisted(clientIp)) {
    if (request) {
      SecurityLogger.logRateLimitExceeded(request, clientIp, type);
    }
    return {
      allowed: false,
      remaining: 0,
      resetAt: Date.now() + 60000,
      blockedUntil: Date.now() + 3600000,
    };
  }

  const config: RateLimitConfig = RATE_LIMITS[type] || RATE_LIMITS.default;
  const key = getRateLimitKey(identifier, type);
  const now = Date.now();

  const entry = rateLimitStore.get(key);

  if (entry?.blockedUntil && entry.blockedUntil > now) {
    if (request) {
      SecurityLogger.logRateLimitExceeded(request, identifier, type);
    }
    return {
      allowed: false,
      remaining: 0,
      resetAt: entry.resetAt,
      blockedUntil: entry.blockedUntil,
    };
  }

  if (!entry || entry.resetAt < now) {
    if (entry) {
      rateLimitStore.delete(key);
    }
    if (!hasRoomForEntry(now)) {
      if (request) {
        SecurityLogger.logRateLimitExceeded(request, identifier, type);
      }
      return {
        allowed: false,
        remaining: 0,
        resetAt: now + config.window,
      };
    }
    const newEntry: RateLimitEntry = {
      count: 1,
      resetAt: now + config.window,
      violations: 0,
    };
    rateLimitStore.set(key, newEntry);
    return {
      allowed: true,
      remaining: config.max - 1,
      resetAt: newEntry.resetAt,
    };
  }

  if (entry.count >= config.max) {
    entry.violations += 1;

    if (config.adaptive && entry.violations > 2) {
      const blockDuration = config.blockDuration || config.window * 2;
      entry.blockedUntil = now + blockDuration;
      entry.resetAt = now + blockDuration;
    }

    if (request) {
      SecurityLogger.logRateLimitExceeded(request, identifier, type);
    }

    return {
      allowed: false,
      remaining: 0,
      resetAt: entry.resetAt,
      blockedUntil: entry.blockedUntil,
    };
  }

  entry.count += 1;
  return {
    allowed: true,
    remaining: config.max - entry.count,
    resetAt: entry.resetAt,
  };
}

/**
 * Rate-limit check that spends one request from the bucket.
 *
 * Args:
 *   identifier: Client address, or any key the caller counts by.
 *   type: Bucket name from `RATE_LIMITS`.
 *   request: Incoming request, used to log a rejection.
 *   ip: Client address when `identifier` also carries an account or other
 *     composite key part; used for the IP allow/deny lists.
 *
 * Returns:
 *   Whether the request is allowed, and the state of the bucket.
 */
export function checkRateLimit(
  identifier: string,
  type: string = 'default',
  request?: Request,
  ip?: string
): RateLimitResult {
  return evaluateRateLimit(identifier, type, request, ip);
}

export function cleanupRateLimitStore(): void {
  pruneExpiredEntries(Date.now());
}

const cleanupTimer = setInterval(cleanupRateLimitStore, 5 * 60 * 1000);
(cleanupTimer as { unref?: () => void }).unref?.();
