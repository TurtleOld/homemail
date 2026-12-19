import type { MailProvider } from '@/providers/mail-provider';
import type { Label } from './types';
import { readStorage, writeStorage, withStorageLock } from './storage';
import { logger } from './logger';
import {
  labelKeyword,
  labelMigrationMarkerKey,
  legacyMessageLabelsStorageKey,
  loadLabels,
  removeInactiveLabelKeywords,
  resumeDeletingLabels,
  withLabelMutationLock,
} from './label-store';

const MIGRATION_BATCH_SIZE = 20;
const MIGRATION_TIME_BUDGET_MS = 1500;
const MIGRATION_READ_WAIT_MS = 1500;
const PENDING_SUPPRESSION_STALE_MS = 30_000;

const CONFIRMED_JMAP_TYPES = new Set([
  'forbidden',
  'notFound',
  'invalidProperties',
  'invalidArguments',
  'notUpdated',
  'tooLarge',
  'rateLimit',
  'accountReadOnly',
  'accountNotFound',
  'stateMismatch',
  'invalidPatch',
  'willDestroy',
  'singleton',
  'mailboxHasEmail',
  'mailboxHasChild',
  'mailboxNotFound',
  'mailboxMismatch',
  'invalidEmail',
  'unknownMethod',
  'unknownCapability',
  'unsupportedFilter',
  'unsupportedSort',
  'anchorNotFound',
  'serverFail',
  'serverPartialFail',
  'cannotCalculateChanges',
  'blobsExist',
  'requestTooLarge',
  'overQuota',
]);

interface MigrationState {
  completedAt?: unknown;
  migratedIds?: unknown;
  migratedLabelsByMessageId?: unknown;
  suppressedByMessageId?: unknown;
  pendingSuppressions?: unknown;
}

interface PendingSuppression {
  labelIds: Set<string>;
  startedAt: number;
}

interface ParsedMigrationState {
  completed: boolean;
  completedAt?: number;
  migratedIds: Set<string>;
  migratedLabelsByMessageId: Map<string, Set<string>>;
  suppressedByMessageId: Map<string, Set<string>>;
  pendingSuppressions: Map<string, PendingSuppression>;
}

interface PendingMigration {
  messageId: string;
  keywords: string[];
  labelIds: string[];
}

const inFlightMigrations = new Map<string, Promise<void>>();
const activeSuppressionMessages = new Map<string, Set<string>>();

/**
 * Marks a suppression operation as active in this process.
 *
 * Args:
 *   accountId: Account owning the operation.
 *   messageId: Message whose label removal is in flight.
 */
function markSuppressionActive(accountId: string, messageId: string): void {
  const messages = activeSuppressionMessages.get(accountId) ?? new Set<string>();
  messages.add(messageId);
  activeSuppressionMessages.set(accountId, messages);
}

/**
 * Releases the in-process marker for a suppression operation.
 *
 * Args:
 *   accountId: Account owning the operation.
 *   messageId: Message whose label removal is no longer active.
 */
function releaseSuppressionActive(accountId: string, messageId: string): void {
  const messages = activeSuppressionMessages.get(accountId);
  if (!messages) {
    return;
  }
  messages.delete(messageId);
  if (messages.size === 0) {
    activeSuppressionMessages.delete(accountId);
  }
}

/**
 * Tells whether a label removal is still active in this process.
 *
 * Args:
 *   accountId: Account owning the operation.
 *   messageId: Message to inspect.
 *
 * Returns:
 *   True when the current process still tracks the operation as in flight.
 */
function isSuppressionActive(accountId: string, messageId: string): boolean {
  return activeSuppressionMessages.get(accountId)?.has(messageId) ?? false;
}

/**
 * Stops tracking a suppression operation without changing stored state.
 *
 * Unknown network outcomes leave pendingSuppressions for the next migration
 * pass to reconcile against the server, so the in-process marker must be
 * released.
 *
 * Args:
 *   accountId: Account owning the operation.
 *   messageId: Message whose operation ended without a confirmed outcome.
 */
export function leavePendingSuppressionForReconciliation(
  accountId: string,
  messageId: string,
): void {
  releaseSuppressionActive(accountId, messageId);
}

/**
 * Parses message id to label ids lists from a stored map.
 *
 * Args:
 *   raw: Raw value of one map-shaped state field.
 *
 * Returns:
 *   Non-empty label id sets keyed by message id.
 */
function parseLabelIdMap(raw: unknown): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return result;
  }
  for (const [messageId, rawLabelIds] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(rawLabelIds)) {
      continue;
    }
    const labelIds = rawLabelIds.filter(
      (labelId): labelId is string => typeof labelId === 'string',
    );
    if (labelIds.length > 0) {
      result.set(messageId, new Set(labelIds));
    }
  }
  return result;
}

/**
 * Serializes a message id to label ids map for storage.
 *
 * Args:
 *   mapValue: Map to serialize.
 *
 * Returns:
 *   Plain object with only non-empty entries.
 */
function serializeLabelIdMap(mapValue: Map<string, Set<string>>): Record<string, string[]> {
  return Object.fromEntries(
    [...mapValue.entries()]
      .filter(([, labelIds]) => labelIds.size > 0)
      .map(([messageId, labelIds]) => [messageId, [...labelIds]]),
  );
}

/**
 * Parses pending suppressions with their start timestamp.
 *
 * Args:
 *   raw: Raw value of the pendingSuppressions state field.
 *
 * Returns:
 *   Pending label ids and start time keyed by message id.
 */
function parsePendingSuppressions(raw: unknown): Map<string, PendingSuppression> {
  const result = new Map<string, PendingSuppression>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return result;
  }
  for (const [messageId, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
    let labelIds: string[] = [];
    let startedAt = 0;
    if (Array.isArray(rawEntry)) {
      labelIds = rawEntry.filter((labelId): labelId is string => typeof labelId === 'string');
    } else if (rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)) {
      const entry = rawEntry as { labelIds?: unknown; startedAt?: unknown };
      if (Array.isArray(entry.labelIds)) {
        labelIds = entry.labelIds.filter(
          (labelId): labelId is string => typeof labelId === 'string',
        );
      }
      startedAt = typeof entry.startedAt === 'number' ? entry.startedAt : 0;
    }
    if (labelIds.length > 0) {
      result.set(messageId, { labelIds: new Set(labelIds), startedAt });
    }
  }
  return result;
}

/**
 * Serializes pending suppressions with their start timestamps.
 *
 * Args:
 *   pendingSuppressions: Map to serialize.
 *
 * Returns:
 *   Plain object with only non-empty entries.
 */
function serializePendingSuppressions(
  pendingSuppressions: Map<string, PendingSuppression>,
): Record<string, { labelIds: string[]; startedAt: number }> {
  return Object.fromEntries(
    [...pendingSuppressions.entries()]
      .filter(([, entry]) => entry.labelIds.size > 0)
      .map(([messageId, entry]) => [
        messageId,
        { labelIds: [...entry.labelIds], startedAt: entry.startedAt },
      ]),
  );
}

/**
 * Reads persisted migration progress without trusting its stored shape.
 *
 * Args:
 *   raw: Raw value of the migration state slot.
 *
 * Returns:
 *   Whether every assignment is done, which messages already migrated, which
 *   label ids the user removed, and which removals are still unconfirmed.
 */
function parseMigrationState(raw: unknown): ParsedMigrationState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      completed: false,
      migratedIds: new Set(),
      migratedLabelsByMessageId: new Map(),
      suppressedByMessageId: new Map(),
      pendingSuppressions: new Map(),
    };
  }
  const state = raw as MigrationState;
  const migratedIds = Array.isArray(state.migratedIds)
    ? new Set(state.migratedIds.filter((id): id is string => typeof id === 'string'))
    : new Set<string>();
  const migratedLabelsByMessageId = parseLabelIdMap(state.migratedLabelsByMessageId);
  const suppressedByMessageId = parseLabelIdMap(state.suppressedByMessageId);
  const pendingSuppressions = parsePendingSuppressions(state.pendingSuppressions);
  const storedCompletedAt =
    typeof state.completedAt === 'number' ? state.completedAt : undefined;
  const completed = storedCompletedAt !== undefined && pendingSuppressions.size === 0;
  return {
    completed,
    ...(completed ? { completedAt: storedCompletedAt } : {}),
    migratedIds,
    migratedLabelsByMessageId,
    suppressedByMessageId,
    pendingSuppressions,
  };
}

/**
 * Serializes migration progress into the storage slot payload.
 *
 * Args:
 *   state: Parsed migration progress.
 *
 * Returns:
 *   A JSON-safe representation that preserves manual suppressions and pending
 *   removal confirmations.
 */
function serializeMigrationState(state: ParsedMigrationState) {
  const migratedLabelsByMessageId = serializeLabelIdMap(
    state.migratedLabelsByMessageId,
  );
  const suppressedByMessageId = serializeLabelIdMap(state.suppressedByMessageId);
  const pendingSuppressions = serializePendingSuppressions(state.pendingSuppressions);
  const completedAt = state.completed ? (state.completedAt ?? Date.now()) : undefined;
  return {
    ...(completedAt !== undefined ? { completedAt } : {}),
    migratedIds: [...state.migratedIds],
    ...(Object.keys(migratedLabelsByMessageId).length > 0
      ? { migratedLabelsByMessageId }
      : {}),
    ...(Object.keys(suppressedByMessageId).length > 0 ? { suppressedByMessageId } : {}),
    ...(Object.keys(pendingSuppressions).length > 0 ? { pendingSuppressions } : {}),
    updatedAt: Date.now(),
  };
}

/**
 * Reads migration state through the shared state lock.
 *
 * Args:
 *   accountId: Account whose migration state is read.
 *
 * Returns:
 *   The latest parsed migration state.
 */
async function readMigrationState(accountId: string): Promise<ParsedMigrationState> {
  const { state } = await updateMigrationState(accountId, () => false);
  return state;
}

/**
 * Applies an update to the latest persisted migration state atomically.
 *
 * Re-reading under the shared state lock prevents a batch progress write from
 * overwriting suppressions recorded by a concurrent request.
 *
 * Args:
 *   accountId: Account whose migration state is updated.
 *   updater: Mutates the parsed state and returns whether to persist it.
 *
 * Returns:
 *   The persisted (or unchanged) state and whether a write happened.
 */
async function updateMigrationState(
  accountId: string,
  updater: (state: ParsedMigrationState) => boolean,
): Promise<{ state: ParsedMigrationState; changed: boolean }> {
  const stateKey = labelMigrationMarkerKey(accountId);
  return withStorageLock(stateKey, async () => {
    const state = parseMigrationState(await readStorage<unknown>(stateKey, null));
    const changed = updater(state);
    if (changed) {
      await writeStorage(stateKey, serializeMigrationState(state));
    }
    return { state, changed };
  });
}

/**
 * Tells whether an Email/set rejection reported this message as not found.
 *
 * Only the structured `notUpdated[messageId].type === 'notFound'` entry
 * proves the message was deleted. The error message text and HTTP status codes
 * are never used for this check.
 *
 * Args:
 *   error: Failure thrown while updating one message's keywords.
 *   messageId: Message whose Email/set rejection is inspected.
 *
 * Returns:
 *   True when the Email/set response reported this message as not found.
 */
export function isNotFoundError(error: unknown, messageId: string): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const record = error as { notUpdated?: unknown };
  if (
    !record.notUpdated ||
    typeof record.notUpdated !== 'object' ||
    Array.isArray(record.notUpdated)
  ) {
    return false;
  }
  const entry = (record.notUpdated as Record<string, unknown>)[messageId];
  return Boolean(
    entry &&
      typeof entry === 'object' &&
      (entry as { type?: unknown }).type === 'notFound',
  );
}

/**
 * Tells whether a JMAP update failure is a confirmed server rejection.
 *
 * Only a structured JMAP rejection (notUpdated or an explicit 4xx response
 * other than 404/408) proves the email was changed or refused. Network errors,
 * timeouts, 404 proxies, and 5xx failures leave the outcome unknown for
 * reconciliation.
 *
 * Args:
 *   error: Failure thrown while updating message keywords.
 *
 * Returns:
 *   True when the server definitively rejected the update.
 */
export function isConfirmedJmapRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const record = error as {
    status?: unknown;
    code?: unknown;
    type?: unknown;
    message?: unknown;
    notUpdated?: unknown;
  };
  if (record.notUpdated !== undefined) {
    return true;
  }
  if (typeof record.status === 'number') {
    return (
      record.status >= 400 &&
      record.status < 500 &&
      record.status !== 408 &&
      record.status !== 404
    );
  }
  const typeOrCode =
    typeof record.type === 'string'
      ? record.type
      : typeof record.code === 'string'
        ? record.code
        : '';
  if (typeOrCode === 'notUpdated' || CONFIRMED_JMAP_TYPES.has(typeOrCode)) {
    return true;
  }
  if (typeof record.message !== 'string') {
    return false;
  }
  const message = record.message;
  if (/JMAP email set error/i.test(message)) {
    return true;
  }
  if (/server rejected the (?:update|destroy)/i.test(message)) {
    return true;
  }
  if (/notupdated/i.test(message)) {
    return true;
  }
  if (/JMAP method error/i.test(message)) {
    return true;
  }
  const statusMatch = message.match(/\b(?:JMAP|HTTP|status)[^0-9]*(4\d\d)\b/i);
  if (statusMatch && statusMatch[1] !== '408' && statusMatch[1] !== '404') {
    return true;
  }
  const plainStatus = message.match(/(?:^|\s)(4\d\d)(?=\s|$)/);
  return Boolean(plainStatus && plainStatus[1] !== '408' && plainStatus[1] !== '404');
}

/**
 * Builds the remaining message keyword assignments from legacy metadata.
 *
 * Args:
 *   legacy: Raw value of the legacy messageLabels slot.
 *   labelsById: Active label metadata keyed by id.
 *   suppressedByMessageId: Label ids removed manually per message.
 *   migratedLabelsByMessageId: Label ids already migrated to JMAP per message.
 *
 * Returns:
 *   Pending assignments that still carry at least one known label keyword.
 */
function pendingFromLegacy(
  legacy: unknown,
  labelsById: Map<string, Label>,
  suppressedByMessageId: Map<string, Set<string>>,
  migratedLabelsByMessageId: Map<string, Set<string>>,
): PendingMigration[] {
  const assignments =
    legacy && typeof legacy === 'object' && !Array.isArray(legacy)
      ? (legacy as Record<string, unknown>)
      : {};
  const pending: PendingMigration[] = [];

  for (const [messageId, rawLabelIds] of Object.entries(assignments)) {
    const suppressed = suppressedByMessageId.get(messageId);
    const migrated = migratedLabelsByMessageId.get(messageId);
    const labelIds = Array.isArray(rawLabelIds)
      ? rawLabelIds
          .filter((labelId): labelId is string => typeof labelId === 'string')
          .filter((labelId) => !suppressed?.has(labelId) && !migrated?.has(labelId))
      : [];
    const migratedLabelIds = Array.from(
      new Set(labelIds.filter((labelId) => labelsById.has(labelId))),
    );
    const keywords = Array.from(
      new Set(
        migratedLabelIds.map((labelId) => labelKeyword(labelsById.get(labelId)!)),
      ),
    );
    if (keywords.length > 0) {
      pending.push({ messageId, keywords, labelIds: migratedLabelIds });
    }
  }

  return pending;
}

/**
 * Records labels the user removed from a message while migration is pending.
 *
 * The intent lives in the migration state instead of the legacy slot so the
 * rollback copy stays intact. Recording happens before the JMAP update so a
 * concurrent migration batch cannot re-add a label the user just removed.
 *
 * Args:
 *   accountId: Account whose migration state is updated.
 *   messageId: Message updated by the user.
 *   labelIds: Label ids the user removed.
 */
export async function suppressLegacyLabelsForMessage(
  accountId: string,
  messageId: string,
  labelIds: string[],
): Promise<void> {
  const uniqueLabelIds = Array.from(
    new Set(labelIds.filter((labelId) => labelId.length > 0)),
  );
  if (uniqueLabelIds.length === 0) {
    return;
  }

  const { changed } = await updateMigrationState(accountId, (state) => {
    if (state.completed) {
      return false;
    }
    const suppressed = state.suppressedByMessageId.get(messageId) ?? new Set<string>();
    let pending = state.pendingSuppressions.get(messageId);
    if (!pending) {
      pending = { labelIds: new Set<string>(), startedAt: Date.now() };
      state.pendingSuppressions.set(messageId, pending);
    }
    for (const labelId of uniqueLabelIds) {
      suppressed.add(labelId);
      pending.labelIds.add(labelId);
    }
    state.suppressedByMessageId.set(messageId, suppressed);
    return true;
  });
  if (changed) {
    markSuppressionActive(accountId, messageId);
  }
}

/**
 * Marks a manual label removal as confirmed after the JMAP update succeeds.
 *
 * Args:
 *   accountId: Account whose migration state is updated.
 *   messageId: Message whose label was removed.
 *   labelIds: Label ids whose removal was confirmed.
 */
export async function confirmLabelSuppression(
  accountId: string,
  messageId: string,
  labelIds: string[],
): Promise<void> {
  if (labelIds.length === 0) {
    return;
  }
  try {
    await updateMigrationState(accountId, (state) => {
      const pending = state.pendingSuppressions.get(messageId);
      if (!pending) {
        return false;
      }
      let changed = false;
      for (const labelId of labelIds) {
        if (pending.labelIds.delete(labelId)) {
          changed = true;
        }
      }
      if (!changed) {
        return false;
      }
      if (pending.labelIds.size === 0) {
        state.pendingSuppressions.delete(messageId);
      }
      return true;
    });
  } finally {
    releaseSuppressionActive(accountId, messageId);
  }
}

/**
 * Rolls back a manual label removal after the JMAP update fails.
 *
 * The suppressed label ids leave the migration state so their legacy binding
 * returns to the migration queue, the message leaves migratedIds so the next
 * batch revisits it, and completion is reopened when needed.
 *
 * Args:
 *   accountId: Account whose migration state is updated.
 *   messageId: Message whose removal failed.
 *   labelIds: Label ids whose suppression failed.
 */
export async function rollbackLabelSuppression(
  accountId: string,
  messageId: string,
  labelIds: string[],
): Promise<void> {
  if (labelIds.length === 0) {
    return;
  }
  try {
    await updateMigrationState(accountId, (state) => {
      const pending = state.pendingSuppressions.get(messageId);
      if (!pending) {
        return false;
      }
      const suppressed = state.suppressedByMessageId.get(messageId);
      let removed = false;
      for (const labelId of labelIds) {
        if (pending.labelIds.delete(labelId)) {
          removed = true;
          suppressed?.delete(labelId);
        }
      }
      if (!removed) {
        return false;
      }
      if (pending.labelIds.size === 0) {
        state.pendingSuppressions.delete(messageId);
      }
      if (suppressed && suppressed.size === 0) {
        state.suppressedByMessageId.delete(messageId);
      }
      const migratedLabels = state.migratedLabelsByMessageId.get(messageId);
      if (migratedLabels) {
        for (const labelId of labelIds) {
          migratedLabels.delete(labelId);
        }
        if (migratedLabels.size === 0) {
          state.migratedLabelsByMessageId.delete(messageId);
        }
      }
      state.migratedIds.delete(messageId);
      state.completed = false;
      state.completedAt = undefined;
      return true;
    });
  } finally {
    releaseSuppressionActive(accountId, messageId);
  }
}

/**
 * Cancels a previously recorded label removal after the label is added again.
 *
 * A failed removal may still sit in pendingSuppressions; a successful add of
 * the same label must cancel it so a later reconciliation cannot remove the
 * freshly added keyword.
 *
 * Args:
 *   accountId: Account whose migration state is updated.
 *   messageId: Message that received the label.
 *   labelIds: Label ids added successfully.
 */
export async function clearLabelSuppression(
  accountId: string,
  messageId: string,
  labelIds: string[],
): Promise<void> {
  const uniqueLabelIds = Array.from(
    new Set(labelIds.filter((labelId) => labelId.length > 0)),
  );
  if (uniqueLabelIds.length === 0) {
    return;
  }
  try {
    await updateMigrationState(accountId, (state) => {
      const pending = state.pendingSuppressions.get(messageId);
      const suppressed = state.suppressedByMessageId.get(messageId);
      let changed = false;
      for (const labelId of uniqueLabelIds) {
        if (pending?.labelIds.delete(labelId)) {
          changed = true;
        }
        if (suppressed?.delete(labelId)) {
          changed = true;
        }
      }
      if (!changed) {
        return false;
      }
      if (pending && pending.labelIds.size === 0) {
        state.pendingSuppressions.delete(messageId);
      }
      if (suppressed && suppressed.size === 0) {
        state.suppressedByMessageId.delete(messageId);
      }
      return true;
    });
  } finally {
    releaseSuppressionActive(accountId, messageId);
  }
}

/**
 * Reconciles pending suppressions that are no longer tracked by this process.
 *
 * After a restart, timeout, or unknown network outcome, idempotently removing
 * the keyword from the server decides the outcome: success or Email/set
 * notFound confirms the suppression, a confirmed rejection rolls it back, and
 * a transient failure leaves it pending for the next pass.
 *
 * Args:
 *   accountId: Account being migrated.
 *   provider: Provider that patches message keywords.
 *   labelsById: Active label metadata keyed by id.
 */
async function reconcileStalePendingSuppressions(
  accountId: string,
  provider: MailProvider,
  labelsById: Map<string, Label>,
): Promise<void> {
  const snapshot = await readMigrationState(accountId);
  if (snapshot.pendingSuppressions.size === 0) {
    return;
  }
  const now = Date.now();

  for (const [messageId, entry] of [...snapshot.pendingSuppressions.entries()]) {
    if (entry.labelIds.size === 0) {
      continue;
    }
    const stale =
      !isSuppressionActive(accountId, messageId) ||
      now - entry.startedAt > PENDING_SUPPRESSION_STALE_MS;
    if (!stale) {
      continue;
    }

    for (const labelId of [...entry.labelIds]) {
      const wasLabelMigrated =
        snapshot.migratedLabelsByMessageId.get(messageId)?.has(labelId) ?? false;
      const label = labelsById.get(labelId);
      const keyword = label ? labelKeyword(label) : undefined;
      if (!keyword) {
        await confirmLabelSuppression(accountId, messageId, [labelId]);
        continue;
      }

      try {
        await provider.updateMessageKeywords(accountId, messageId, { [keyword]: null });
        await confirmLabelSuppression(accountId, messageId, [labelId]);
      } catch (error) {
        if (isNotFoundError(error, messageId)) {
          await confirmLabelSuppression(accountId, messageId, [labelId]);
          continue;
        }
        if (isConfirmedJmapRejection(error)) {
          if (typeof provider.getMessage !== 'function') {
            logger.warn('[labels] Cannot verify pending label removal without message lookup', {
              accountId,
              messageId,
              labelId,
            });
            continue;
          }
          let message;
          try {
            message = await provider.getMessage(accountId, messageId);
          } catch (readError) {
            logger.warn('[labels] Could not verify pending label removal', {
              accountId,
              messageId,
              labelId,
              error: readError instanceof Error ? readError.message : String(readError),
            });
            continue;
          }
          const keywords = message?.keywords ?? {};
          const keywordPresent = Boolean(message && keywords[keyword] === true);
          if (keywordPresent || !wasLabelMigrated) {
            await rollbackLabelSuppression(accountId, messageId, [labelId]);
          } else {
            await confirmLabelSuppression(accountId, messageId, [labelId]);
          }
          continue;
        }
        logger.warn('[labels] Could not reconcile pending label removal', {
          accountId,
          messageId,
          labelId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

/**
 * Moves legacy local message-label assignments into native JMAP keywords.
 *
 * Progress is persisted after every migrated message, so a transient server
 * failure retries only the remaining messages on the next request while the
 * batch and time budget keep that retry from blocking mail loading. Parallel
 * callers share one in-flight pass per account. The legacy slot stays in
 * storage as a rollback copy.
 *
 * Args:
 *   accountId: Account whose legacy assignments are migrated.
 *   provider: Provider that writes the keywords to the mail server.
 *
 * Returns:
 *   The promise of the active migration pass for the account.
 */
export function migrateLegacyMessageLabels(
  accountId: string,
  provider: MailProvider,
): Promise<void> {
  void resumeDeletingLabels(accountId, provider);

  const existing = inFlightMigrations.get(accountId);
  if (existing) {
    return existing;
  }

  let run: Promise<void>;
  run = runLegacyMessageLabelsMigration(accountId, provider).then(
    () => {
      if (inFlightMigrations.get(accountId) === run) {
        inFlightMigrations.delete(accountId);
      }
    },
    (error) => {
      if (inFlightMigrations.get(accountId) === run) {
        inFlightMigrations.delete(accountId);
      }
      logger.warn('[labels] Legacy label migration could not run', {
        accountId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
  inFlightMigrations.set(accountId, run);
  return run;
}

/**
 * Waits for label migration only within a short reader budget.
 *
 * A slow JMAP update keeps running in the background while the mail listing or
 * statistics response proceeds with the current labels.
 *
 * Args:
 *   accountId: Account whose migration is awaited.
 *   provider: Provider used when starting the migration pass.
 *   timeoutMs: Maximum time a read request waits for the pass.
 */
export async function waitForLegacyMessageLabelsMigration(
  accountId: string,
  provider: MailProvider,
  timeoutMs: number = MIGRATION_READ_WAIT_MS,
): Promise<void> {
  const migration = migrateLegacyMessageLabels(accountId, provider);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([migration, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Runs label migration until it is complete or cannot make progress.
 *
 * Used by backup export, where a partial keyword snapshot would silently omit
 * legacy assignments. A stuck migration throws instead of letting the caller
 * produce an incomplete archive.
 *
 * Args:
 *   accountId: Account whose legacy assignments are migrated.
 *   provider: Provider that writes the keywords to the mail server.
 */
export async function ensureLegacyMessageLabelsMigrated(
  accountId: string,
  provider: MailProvider,
): Promise<void> {
  for (;;) {
    const before = await readMigrationState(accountId);
    if (before.completed) {
      return;
    }
    await migrateLegacyMessageLabels(accountId, provider);
    const after = await readMigrationState(accountId);
    if (after.completed) {
      return;
    }
    if (!hasMigrationProgress(before, after)) {
      throw new Error('Legacy label migration did not complete');
    }
  }
}

/**
 * Counts label ids stored in a per-message map.
 *
 * Args:
 *   entries: Message id to label id set map.
 *
 * Returns:
 *   Total number of label assignments carried by the map.
 */
function countLabelAssignments(entries: Map<string, Set<string>>): number {
  let total = 0;
  for (const labelIds of entries.values()) {
    total += labelIds.size;
  }
  return total;
}

interface MigrationProgress {
  migratedMessages: number;
  migratedLabels: number;
  confirmedSuppressions: number;
  pendingSuppressions: number;
}

/**
 * Collects the counters that show how far label migration has moved.
 *
 * Pending suppressions are counted separately from confirmed ones: a
 * rollback removes the entry from both maps, so the difference between them
 * cannot tell that the pending removal was resolved.
 *
 * Args:
 *   state: Parsed migration state.
 *
 * Returns:
 *   Progress counters of the state.
 */
function migrationProgress(state: ParsedMigrationState): MigrationProgress {
  const pendingLabelCount = [...state.pendingSuppressions.values()].reduce(
    (total, entry) => total + entry.labelIds.size,
    0,
  );
  return {
    migratedMessages: state.migratedIds.size,
    migratedLabels: countLabelAssignments(state.migratedLabelsByMessageId),
    confirmedSuppressions:
      countLabelAssignments(state.suppressedByMessageId) - pendingLabelCount,
    pendingSuppressions: pendingLabelCount,
  };
}

/**
 * Tells whether one migration pass resolved any work.
 *
 * Args:
 *   before: State before the pass.
 *   after: State after the pass.
 *
 * Returns:
 *   True when messages, labels or suppressions advanced.
 */
function hasMigrationProgress(
  before: ParsedMigrationState,
  after: ParsedMigrationState,
): boolean {
  const beforeProgress = migrationProgress(before);
  const afterProgress = migrationProgress(after);
  return (
    afterProgress.migratedMessages > beforeProgress.migratedMessages ||
    afterProgress.migratedLabels > beforeProgress.migratedLabels ||
    afterProgress.confirmedSuppressions > beforeProgress.confirmedSuppressions ||
    afterProgress.pendingSuppressions < beforeProgress.pendingSuppressions
  );
}

/**
 * Runs one bounded migration batch for an account.
 *
 * Args:
 *   accountId: Account whose legacy assignments are migrated.
 *   provider: Provider that writes the keywords to the mail server.
 */
async function runLegacyMessageLabelsMigration(
  accountId: string,
  provider: MailProvider,
): Promise<void> {
  try {
    await withLabelMutationLock(accountId, async () => {
      const initial = await readMigrationState(accountId);
      if (initial.completed) {
        return;
      }

      const labels = await loadLabels(accountId);
      const legacy = await readStorage<unknown>(legacyMessageLabelsStorageKey(accountId), {});
      const labelsById = new Map(labels.map((label) => [label.id, label]));
      await reconcileStalePendingSuppressions(accountId, provider, labelsById);

      const state = await readMigrationState(accountId);
      if (state.completed) {
        return;
      }
      const assignments = pendingFromLegacy(
        legacy,
        labelsById,
        state.suppressedByMessageId,
        state.migratedLabelsByMessageId,
      );
      const pending = assignments.filter((entry) => !state.migratedIds.has(entry.messageId));

      if (pending.length === 0) {
        await updateMigrationState(accountId, (current) => {
          if (current.pendingSuppressions.size > 0) {
            if (current.completed || current.completedAt !== undefined) {
              current.completed = false;
              current.completedAt = undefined;
              return true;
            }
            return false;
          }
          if (current.completed) {
            return false;
          }
          current.completed = true;
          current.completedAt = Date.now();
          return true;
        });
        return;
      }

      const startedAt = Date.now();
      let attempted = 0;

      for (const entry of pending) {
        if (
          attempted >= MIGRATION_BATCH_SIZE ||
          Date.now() - startedAt >= MIGRATION_TIME_BUDGET_MS
        ) {
          break;
        }
        attempted += 1;

        const latest = await readMigrationState(accountId);
        if (latest.completed || latest.migratedIds.has(entry.messageId)) {
          continue;
        }
        const currentAssignments = pendingFromLegacy(
          legacy,
          labelsById,
          latest.suppressedByMessageId,
          latest.migratedLabelsByMessageId,
        );
        const currentEntry = currentAssignments.find(
          (candidate) => candidate.messageId === entry.messageId,
        );
        if (!currentEntry) {
          continue;
        }

        try {
          await provider.updateMessageKeywords(accountId, entry.messageId, {
            add: currentEntry.keywords,
          });
          await removeInactiveLabelKeywords(
            accountId,
            provider,
            entry.messageId,
            currentEntry.keywords,
          );
          await updateMigrationState(accountId, (current) => {
            current.migratedIds.add(entry.messageId);
            const migratedLabels =
              current.migratedLabelsByMessageId.get(entry.messageId) ??
              new Set<string>();
            for (const labelId of currentEntry.labelIds) {
              migratedLabels.add(labelId);
            }
            current.migratedLabelsByMessageId.set(entry.messageId, migratedLabels);
            return true;
          });
        } catch (error) {
          if (isNotFoundError(error, entry.messageId)) {
            await updateMigrationState(accountId, (current) => {
              current.migratedIds.add(entry.messageId);
              return true;
            });
            continue;
          }
          logger.warn('[labels] Failed to migrate legacy message label', {
            accountId,
            messageId: entry.messageId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      await updateMigrationState(accountId, (current) => {
        if (current.pendingSuppressions.size > 0) {
          if (current.completed || current.completedAt !== undefined) {
            current.completed = false;
            current.completedAt = undefined;
            return true;
          }
          return false;
        }
        const currentAssignments = pendingFromLegacy(
          legacy,
          labelsById,
          current.suppressedByMessageId,
          current.migratedLabelsByMessageId,
        );
        const remaining = currentAssignments.some(
          (entry) => !current.migratedIds.has(entry.messageId),
        );
        if (!remaining) {
          if (current.completed) {
            return false;
          }
          current.completed = true;
          current.completedAt = Date.now();
          return true;
        }
        if (current.completed || current.completedAt !== undefined) {
          current.completed = false;
          current.completedAt = undefined;
          return true;
        }
        return false;
      });
    });
  } catch (error) {
    logger.warn('[labels] Legacy label migration could not run', {
      accountId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
