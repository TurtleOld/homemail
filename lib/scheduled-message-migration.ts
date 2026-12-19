/**
 * One-time migration of the legacy local scheduled-message queue to native
 * JMAP delayed submissions.
 *
 * Existing rows live under the `allScheduledMessages` slot. Each record is
 * moved into a migration slot, written ahead as `sending` before
 * EmailSubmission/set is called, and removed only after the server response
 * provides the created submission id. An interrupted attempt becomes
 * `needs_review` and is never retried automatically.
 */

import crypto from 'node:crypto';
import { logger } from '@/lib/logger';
import { withStorageLease, type StorageLease } from '@/lib/database';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { OAuthTokenStore, type StoredToken } from '@/lib/oauth-token-store';
import { decryptData, readStorage, withStorageLock, writeStorage } from '@/lib/storage';
import {
  DelayedSendError,
  SendRejectedError,
  type MailProvider,
} from '@/providers/mail-provider';

const LEGACY_QUEUE_KEY = 'allScheduledMessages';
const MIGRATION_STORE_KEY = 'scheduledMessageMigration';

export type MigratedScheduledStatus =
  | 'pending'
  | 'sending'
  | 'needs_review'
  | 'failed'
  | 'retained';

interface LegacyScheduledAttachment {
  filename: string;
  mime: string;
  data: string;
  disposition?: 'attachment' | 'inline';
  contentId?: string;
}

interface LegacyScheduledMessage {
  id: string;
  accountId?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  html?: string;
  attachments?: LegacyScheduledAttachment[];
  sendAt?: string;
  draftId?: string;
  identityId?: string;
  inReplyTo?: string;
  references?: string[];
  requestReadReceipt?: boolean;
  createdAt?: string;
  status?: string;
  lastError?: string;
}

export interface MigratedScheduledMessage {
  id: string;
  accountId: string;
  /** Stable key derived from the legacy record id, kept for reconciliation. */
  correlationKey: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html: string;
  attachments?: LegacyScheduledAttachment[];
  sendAt: string;
  draftId?: string;
  identityId?: string;
  inReplyTo?: string;
  references?: string[];
  requestReadReceipt?: boolean;
  createdAt?: string;
  status: MigratedScheduledStatus;
  lastError?: string;
  attempt?: { startedAt: string };
  submissionId?: string;
}

export interface ScheduledMigrationStore {
  records: MigratedScheduledMessage[];
  mappings: Record<string, string>;
}

export interface MigratedScheduledSummary {
  id: string;
  subject: string;
  to: string[];
  sendAt: string;
  status: 'needs_review' | 'failed' | 'retained';
  reason?: string;
}

/**
 * Builds the cross-process lease key of one account's migration.
 *
 * The account id is hashed so an address-like id cannot violate the storage
 * key validation rules.
 *
 * Args:
 *   accountId: Account running the migration.
 *
 * Returns:
 *   Lease key shared by every process migrating that account.
 */
function migrationLeaseKey(accountId: string): string {
  const digest = crypto.createHash('sha256').update(accountId).digest('hex');
  return `scheduled-migration:${digest}`;
}

/**
 * Reads the migration store, defaulting to an empty store.
 *
 * Returns:
 *   Persisted migration records and correlation mappings.
 */
function readStore(): Promise<ScheduledMigrationStore> {
  return readStorage<ScheduledMigrationStore>(MIGRATION_STORE_KEY, {
    records: [],
    mappings: {},
  });
}

/**
 * Applies a change to the migration store under its storage lock.
 *
 * Args:
 *   update: Receives the freshest store and returns false to skip the write.
 *
 * Returns:
 *   True when the store was written.
 */
async function updateStore(
  update: (store: ScheduledMigrationStore) => boolean | void | Promise<boolean | void>,
): Promise<boolean> {
  let changed = false;
  await withStorageLock(MIGRATION_STORE_KEY, async () => {
    const store = await readStore();
    const result = await update(store);
    if (result === false) {
      return;
    }
    await writeStorage(MIGRATION_STORE_KEY, store);
    changed = true;
  });
  return changed;
}

/**
 * Converts one legacy queue row into the migration state machine.
 *
 * Only pending rows may be submitted; uncertain or already sent rows keep a
 * state that is never retried automatically.
 *
 * Args:
 *   accountId: Account owning the legacy row.
 *   message: Raw row read from the legacy queue slot.
 *
 * Returns:
 *   Normalized migration record, or null for a finalized sent row.
 */
function normalizeLegacyRecord(
  accountId: string,
  message: LegacyScheduledMessage,
): MigratedScheduledMessage | null {
  if (!message || typeof message.id !== 'string' || !message.id) {
    return null;
  }
  const base: MigratedScheduledMessage = {
    id: message.id,
    accountId,
    correlationKey: `legacy:${message.id}`,
    to: Array.isArray(message.to) ? message.to : [],
    ...(message.cc?.length ? { cc: message.cc } : {}),
    ...(message.bcc?.length ? { bcc: message.bcc } : {}),
    subject: typeof message.subject === 'string' ? message.subject : '',
    html: typeof message.html === 'string' ? message.html : '',
    ...(Array.isArray(message.attachments) && message.attachments.length > 0
      ? { attachments: message.attachments }
      : {}),
    sendAt: typeof message.sendAt === 'string' ? message.sendAt : '',
    ...(message.draftId ? { draftId: message.draftId } : {}),
    ...(message.identityId ? { identityId: message.identityId } : {}),
    ...(message.inReplyTo ? { inReplyTo: message.inReplyTo } : {}),
    ...(message.references?.length ? { references: message.references } : {}),
    ...(message.requestReadReceipt ? { requestReadReceipt: true } : {}),
    ...(message.createdAt ? { createdAt: message.createdAt } : {}),
    status: 'pending',
  };

  switch (message.status) {
    case undefined:
    case '':
    case 'pending':
      return base;
    case 'sent':
      // A confirmed send is finalized without sending it again.
      return null;
    case 'sending':
      return {
        ...base,
        status: 'needs_review',
        lastError: 'Previous run stopped while sending; delivery result is unknown',
      };
    case 'needs_review':
      return {
        ...base,
        status: 'needs_review',
        ...(message.lastError ? { lastError: message.lastError } : {}),
      };
    case 'failed':
      return {
        ...base,
        status: 'failed',
        ...(message.lastError ? { lastError: message.lastError } : {}),
      };
    default:
      return {
        ...base,
        status: 'needs_review',
        lastError: `Unknown legacy status: ${message.status}`,
      };
  }
}

/**
 * Moves legacy queue rows of an account into the migration store.
 *
 * The legacy slot is cleared for the account in the same transaction as the
 * migration records are written, so a restart cannot import them twice or
 * process an old status that was already normalized.
 *
 * Args:
 *   accountId: Account whose legacy queue is imported.
 */
async function importLegacyQueue(accountId: string): Promise<void> {
  await withStorageLock([LEGACY_QUEUE_KEY, MIGRATION_STORE_KEY], async () => {
    const legacy = await readStorage<Record<string, LegacyScheduledMessage[]>>(
      LEGACY_QUEUE_KEY,
      {},
    );
    const legacyMessages = legacy[accountId];
    if (!Array.isArray(legacyMessages) || legacyMessages.length === 0) {
      return;
    }

    const store = await readStore();
    for (const legacyMessage of legacyMessages) {
      const normalized = normalizeLegacyRecord(accountId, legacyMessage);
      if (!normalized) continue;
      if (store.records.some((record) => record.accountId === accountId && record.id === normalized.id)) {
        continue;
      }
      store.records.push(normalized);
    }

    delete legacy[accountId];
    await writeStorage(LEGACY_QUEUE_KEY, legacy);
    await writeStorage(MIGRATION_STORE_KEY, store);
  });
}

/**
 * Tells whether a stored body has the shape of an encrypted payload.
 *
 * Args:
 *   value: Stored `html` field of a legacy scheduled message.
 *
 * Returns:
 *   True when the value round-trips through base64url decoding.
 */
function looksEncrypted(value: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return false;
  }
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length >= 32 && bytes.toString('base64url') === value;
}

/**
 * Decodes the HTML body stored with a legacy scheduled message.
 *
 * Args:
 *   storedHtml: Stored `html` field of a legacy scheduled message.
 *
 * Returns:
 *   Body to send, or null when an encrypted body cannot be decrypted.
 */
function readLegacyScheduledHtml(storedHtml: string): string | null {
  const decrypted = decryptData(storedHtml);
  if (decrypted !== null) {
    return decrypted;
  }
  return looksEncrypted(storedHtml) ? null : storedHtml;
}

/**
 * Moves any interrupted `sending` attempts to `needs_review`.
 *
 * The request may already have reached the server, so an interrupted attempt
 * must never be submitted again automatically.
 *
 * Args:
 *   accountId: Account whose records are checked.
 */
async function recoverInterruptedSends(accountId: string): Promise<void> {
  await updateStore((store) => {
    let changed = false;
    for (const record of store.records) {
      if (record.accountId !== accountId || record.status !== 'sending') {
        continue;
      }
      record.status = 'needs_review';
      record.lastError = 'Delivery result is unknown; previous attempt may have reached the server';
      delete record.attempt;
      changed = true;
    }
    return changed;
  });
}

/**
 * Atomically claims a pending migration record as `sending`.
 *
 * The write-ahead state is persisted before EmailSubmission/set is called, so
 * a crash after the network call leaves a record that is reconciled instead of
 * submitted twice.
 *
 * Args:
 *   accountId: Account owning the record.
 *   recordId: Legacy scheduled-message id.
 *   now: Start time written into the attempt marker.
 *
 * Returns:
 *   The claimed record, or null when it is no longer pending.
 */
async function claimRecord(
  accountId: string,
  recordId: string,
  now: Date,
): Promise<MigratedScheduledMessage | null> {
  let claimed: MigratedScheduledMessage | null = null;
  await updateStore((store) => {
    const record = store.records.find(
      (item) => item.accountId === accountId && item.id === recordId,
    );
    if (!record || record.status !== 'pending') {
      return false;
    }
    record.status = 'sending';
    record.attempt = { startedAt: now.toISOString() };
    delete record.lastError;
    claimed = { ...record };
    return true;
  });
  return claimed;
}

/**
 * Persists the terminal outcome of a claimed record.
 *
 * Args:
 *   accountId: Account owning the record.
 *   recordId: Legacy scheduled-message id.
 *   status: Outcome that requires no further automatic action.
 *   reason: User-visible explanation stored with the record.
 */
async function setRecordOutcome(
  accountId: string,
  recordId: string,
  status: 'needs_review' | 'failed' | 'retained',
  reason: string,
): Promise<void> {
  await updateStore((store) => {
    const record = store.records.find(
      (item) => item.accountId === accountId && item.id === recordId,
    );
    if (!record) {
      return false;
    }
    record.status = status;
    record.lastError = reason;
    delete record.attempt;
    return true;
  });
}

/**
 * Stores the server id mapping and removes the accepted local record.
 *
 * Args:
 *   accountId: Account owning the record.
 *   record: Record the server accepted.
 *   serverId: Submission or message id returned by the server.
 */
async function finalizeRecord(
  accountId: string,
  record: MigratedScheduledMessage,
  serverId: string | undefined,
): Promise<void> {
  await updateStore((store) => {
    if (serverId) {
      store.mappings[record.correlationKey] = serverId;
    }
    store.records = store.records.filter(
      (item) => !(item.accountId === accountId && item.id === record.id),
    );
    return true;
  });
}

/**
 * Formats an error for storage and user display.
 *
 * Args:
 *   error: Error thrown by the provider.
 *
 * Returns:
 *   Truncated message text.
 */
function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

/**
 * Migrates a record with a definite pending state to a native submission.
 *
 * Future records become delayed submissions through HOLDUNTIL; records whose
 * send time is already due are submitted immediately. A record the account
 * cannot hold is retained locally for rescheduling instead of being sent early.
 *
 * Args:
 *   accountId: Account owning the record.
 *   recordId: Legacy scheduled-message id.
 *   provider: Mail provider of the account.
 *   now: Current time used for the due check.
 */
async function processPendingRecord(
  accountId: string,
  recordId: string,
  provider: MailProvider,
  now: Date,
  lease: StorageLease,
): Promise<void> {
  const record = await claimRecord(accountId, recordId, now);
  if (!record) {
    return;
  }

  const sendAtMs = Date.parse(record.sendAt);
  if (!Number.isFinite(sendAtMs)) {
    await setRecordOutcome(accountId, record.id, 'failed', 'Scheduled send time is invalid');
    return;
  }

  const html = readLegacyScheduledHtml(record.html);
  if (html === null) {
    await setRecordOutcome(
      accountId,
      record.id,
      'failed',
      'Body cannot be decrypted with the current SESSION_SECRET',
    );
    return;
  }

  const future = sendAtMs > now.getTime();
  let holdUntil: string | undefined;
  if (future) {
    const delaySeconds = Math.ceil((sendAtMs - now.getTime()) / 1000);
    await lease?.assertHeld();
    const capability = provider.getDelayedSendCapability
      ? await provider.getDelayedSendCapability(accountId)
      : { supported: false, maxDelayedSend: 0, futureRelease: false };
    if (!capability.supported) {
      const reason =
        capability.reason === 'capability-missing'
          ? 'The account does not support sending'
          : 'FUTURERELEASE (futureRelease) is not enabled on the mail server';
      await setRecordOutcome(accountId, record.id, 'retained', reason);
      return;
    }
    if (delaySeconds > capability.maxDelayedSend) {
      await setRecordOutcome(
        accountId,
        record.id,
        'retained',
        `Requested delay exceeds the account limit of ${capability.maxDelayedSend} seconds`,
      );
      return;
    }
    holdUntil = new Date(sendAtMs).toISOString();
  }

  let submissionId: string | undefined;
  try {
    await lease?.assertHeld();
    const result = await provider.sendMessage(accountId, {
      to: record.to,
      cc: record.cc,
      bcc: record.bcc,
      subject: record.subject,
      html,
      ...(record.identityId ? { identityId: record.identityId } : {}),
      ...(record.inReplyTo ? { inReplyTo: record.inReplyTo } : {}),
      ...(record.references ? { references: record.references } : {}),
      ...(record.requestReadReceipt ? { requestReadReceipt: true } : {}),
      attachments: record.attachments?.map((attachment) => ({
        filename: attachment.filename,
        mime: attachment.mime,
        data: Buffer.from(attachment.data, 'base64'),
        ...(attachment.disposition ? { disposition: attachment.disposition } : {}),
        ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
      })),
      ...(holdUntil ? { holdUntil } : {}),
    });
    submissionId = typeof result === 'string' ? undefined : result.submissionId;
  } catch (error) {
    if (error instanceof DelayedSendError) {
      await setRecordOutcome(
        accountId,
        record.id,
        'retained',
        error.code === 'future-release-unsupported'
          ? 'FUTURERELEASE (futureRelease) is not enabled on the mail server'
          : error.message,
      );
    } else if (error instanceof SendRejectedError) {
      logger.error(`Failed to send migrated scheduled message ${record.id}:`, error);
      await setRecordOutcome(accountId, record.id, 'failed', errorMessage(error));
    } else {
      // Stalwart may have queued the message for SMTP before failing to save
      // the EmailSubmission object, so reconcile instead of retrying blindly.
      logger.error(
        `Migrated scheduled message ${record.id} failed with an uncertain outcome; marked needs_review`,
        error,
      );
      await setRecordOutcome(
        accountId,
        record.id,
        'needs_review',
        `Delivery result may be unknown: ${errorMessage(error)}`,
      );
    }
    return;
  }

  if (!submissionId) {
    logger.error(
      `Migrated scheduled message ${record.id} response did not include a submission id; marked needs_review`,
    );
    await setRecordOutcome(
      accountId,
      record.id,
      'needs_review',
      'Server response did not include a submission id',
    );
    return;
  }

  // The server accepted the message. A storage failure from here leaves the
  // `sending` claim, which recovery turns into needs_review instead of retrying.
  try {
    await finalizeRecord(accountId, record, submissionId);
  } catch (error) {
    logger.error(
      `Migrated scheduled message ${record.id} was sent but its state could not be saved; ` +
        'it will not be sent again automatically',
      error,
    );
    return;
  }

  if (record.draftId) {
    try {
      await lease?.assertHeld();
      await provider.deleteDraft(accountId, record.draftId);
    } catch (error) {
      logger.error(`Failed to delete draft ${record.draftId} of migrated message ${record.id}:`, error);
    }
  }
}

/**
 * Migrates the legacy scheduled-message queue of an account.
 *
 * Runs once per attempt under a cross-process lease, imports pending legacy
 * records, and converts each definite record through the write-ahead protocol.
 * Records already in `sending`, `needs_review`, `failed`, or `retained` are
 * never submitted automatically.
 *
 * Args:
 *   accountId: Account whose legacy queue is migrated.
 *   provider: Mail provider of the account.
 *   now: Current time used for due checks.
 */
export async function migrateLegacyScheduledMessages(
  accountId: string,
  provider: MailProvider,
  now: Date = new Date(),
): Promise<void> {
  await withStorageLease(migrationLeaseKey(accountId), async (lease) => {
    await lease?.assertHeld();
    await importLegacyQueue(accountId);
    await recoverInterruptedSends(accountId);
    const store = await readStore();
    const pendingIds = store.records
      .filter((record) => record.accountId === accountId && record.status === 'pending')
      .map((record) => record.id);
    for (const id of pendingIds) {
      await lease?.assertHeld();
      await processPendingRecord(accountId, id, provider, now, lease);
    }
  });
}

/**
 * Migrates every account with legacy queue rows or unfinished migration records.
 *
 * Covers both the legacy queue slot and records already imported into the
 * migration store, so a restart in the middle of a pass processes pending
 * rows and moves interrupted sending rows to needs_review. Runs best-effort
 * at server start. Accounts without stored OAuth tokens are skipped and
 * picked up on their first authenticated request instead.
 *
 * Returns:
 *   Account ids offered to the migration.
 */
export async function migrateQueuedScheduledMessages(): Promise<string[]> {
  const legacy = await readStorage<Record<string, unknown>>(LEGACY_QUEUE_KEY, {});
  const migrationStore = await readStore();
  const accountIdSet = new Set<string>();
  for (const [accountId, messages] of Object.entries(legacy)) {
    if (Array.isArray(messages) && messages.length > 0) {
      accountIdSet.add(accountId);
    }
  }
  for (const record of migrationStore.records) {
    if (record.status === 'pending' || record.status === 'sending') {
      accountIdSet.add(record.accountId);
    }
  }
  const accountIds = [...accountIdSet];
  if (accountIds.length === 0) {
    return [];
  }

  let tokens: Map<string, StoredToken>;
  try {
    const tokenStore = new OAuthTokenStore();
    tokenStore.invalidateCache();
    tokens = await tokenStore.loadTokens();
  } catch (error) {
    logger.error('[scheduled-migration] Failed to load OAuth tokens:', error);
    return [];
  }

  const migrated: string[] = [];
  for (const accountId of accountIds) {
    if (!tokens.has(accountId)) {
      logger.warn(
        `[scheduled-migration] Skipping legacy queue of ${accountId}: no OAuth token stored`,
      );
      continue;
    }
    try {
      const provider = getMailProviderForAccount(accountId);
      await migrateLegacyScheduledMessages(accountId, provider);
      migrated.push(accountId);
    } catch (error) {
      logger.error(
        `[scheduled-migration] Failed to migrate legacy queue of ${accountId}:`,
        error,
      );
    }
  }
  return migrated;
}

/**
 * Lists migration records that need a user decision.
 *
 * Args:
 *   accountId: Account whose records are listed.
 *
 * Returns:
 *   Records retained for rescheduling or reconciliation, without body content.
 */
export async function listMigratedScheduledMessages(
  accountId: string,
): Promise<MigratedScheduledSummary[]> {
  const store = await readStore();
  return store.records
    .filter(
      (record) =>
        record.accountId === accountId &&
        (record.status === 'needs_review' ||
          record.status === 'failed' ||
          record.status === 'retained'),
    )
    .map((record) => ({
      id: record.id,
      subject: record.subject,
      to: record.to,
      sendAt: record.sendAt,
      status: record.status as MigratedScheduledSummary['status'],
      ...(record.lastError ? { reason: record.lastError } : {}),
    }))
    .sort((a, b) => Date.parse(a.sendAt) - Date.parse(b.sendAt));
}

/**
 * Removes one migration record the user resolved or discarded.
 *
 * Args:
 *   accountId: Account owning the record.
 *   recordId: Legacy scheduled-message id.
 */
export async function discardMigratedScheduledMessage(
  accountId: string,
  recordId: string,
): Promise<void> {
  await updateStore((store) => {
    const before = store.records.length;
    store.records = store.records.filter(
      (record) => !(record.accountId === accountId && record.id === recordId),
    );
    return store.records.length !== before;
  });
}

/**
 * Marks a provably unsent or retained migration record pending again.
 *
 * Args:
 *   accountId: Account owning the record.
 *   recordId: Legacy scheduled-message id.
 *
 * Returns:
 *   Whether the record was queued, missing, or no longer retryable.
 */
export async function retryMigratedScheduledMessage(
  accountId: string,
  recordId: string,
): Promise<'queued' | 'not_found' | 'not_retryable'> {
  let missing = false;
  const queued = await updateStore((store) => {
    const record = store.records.find(
      (item) => item.accountId === accountId && item.id === recordId,
    );
    if (!record) {
      missing = true;
      return false;
    }
    if (record.status !== 'failed' && record.status !== 'retained') {
      return false;
    }
    record.status = 'pending';
    delete record.lastError;
    delete record.attempt;
    return true;
  });
  if (queued) return 'queued';
  return missing ? 'not_found' : 'not_retryable';
}
