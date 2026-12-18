import type { MailboxQuota } from '@/lib/types';

/** Share of the hard limit at which the mailbox storage warning appears. */
export const QUOTA_WARNING_RATIO = 0.8;

const MAIL_QUOTA_TYPES = new Set(['Mail', 'Email']);
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** One Quota object as the JMAP server reports it (RFC 9425, section 4.1). */
export type QuotaRecord = {
  id?: string;
  name?: string;
  resourceType: string;
  used: number;
  hardLimit: number;
  scope?: string;
  types?: string[];
  warnLimit?: number | null;
  softLimit?: number | null;
};

/**
 * Picks the mailbox storage quota from the quotas of an account.
 *
 * The octets quota covering mail data types wins over other resource types;
 * an account-scoped quota wins over a shared domain or server quota.
 *
 * Args:
 *   quotas: Quota objects returned by `Quota/get`.
 *
 * Returns:
 *   The mailbox storage quota, or null when the server reports none.
 */
export function selectMailboxQuota(quotas: QuotaRecord[]): MailboxQuota | null {
  const octets = quotas.filter((quota) => quota.resourceType === 'octets');
  const mail = octets.filter((quota) =>
    (quota.types ?? []).some((type) => MAIL_QUOTA_TYPES.has(type))
  );
  const untyped = octets.filter((quota) => (quota.types ?? []).length === 0);
  const candidates = mail.length > 0 ? mail : untyped;
  const chosen = candidates.find((quota) => quota.scope === 'account') ?? candidates[0];
  if (!chosen || !Number.isFinite(chosen.used) || !Number.isFinite(chosen.hardLimit)) {
    return null;
  }

  return {
    used: chosen.used,
    hardLimit: chosen.hardLimit,
    ...(typeof chosen.warnLimit === 'number' ? { warnLimit: chosen.warnLimit } : {}),
    ...(typeof chosen.softLimit === 'number' ? { softLimit: chosen.softLimit } : {}),
  };
}

/**
 * Tells whether a mailbox is close enough to its limit to warn the user.
 *
 * The server's warn and soft limits win when present; otherwise the warning
 * appears once a share of the hard limit is used.
 *
 * Args:
 *   quota: Mailbox storage quota.
 *
 * Returns:
 *   True when the user should see an approaching-limit warning.
 */
export function isQuotaWarning(quota: MailboxQuota): boolean {
  if (!Number.isFinite(quota.hardLimit) || quota.hardLimit <= 0) {
    return false;
  }
  if (typeof quota.warnLimit === 'number' && quota.warnLimit > 0) {
    return quota.used >= quota.warnLimit;
  }
  if (typeof quota.softLimit === 'number' && quota.softLimit > 0) {
    return quota.used >= quota.softLimit;
  }
  return quota.used / quota.hardLimit >= QUOTA_WARNING_RATIO;
}

/**
 * Formats a byte count in binary units for the storage indicator.
 *
 * Args:
 *   bytes: Size in bytes.
 *
 * Returns:
 *   Human-readable size, for example `1.5 GB`.
 */
export function formatQuotaBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const rounded = unitIndex === 0 || value >= 10 ? Math.round(value) : Number(value.toFixed(1));
  return `${rounded} ${BYTE_UNITS[unitIndex]}`;
}
