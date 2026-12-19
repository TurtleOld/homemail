import type { FilterCondition, FilterGroup, Label, MessageFilter } from './types';
import type { MailProvider } from '@/providers/mail-provider';
import { readStorage, writeStorage, withStorageLock } from './storage';
import { withInProcessLock } from './in-process-lock';
import { logger } from './logger';
import {
  isLabelKeyword,
  labelKeywordFor,
  labelKeywordFromTagValue,
  uniqueLabelKeyword,
} from './label-keywords';

const LABELS_KEY_PREFIX = 'labels';
const LEGACY_MESSAGE_LABELS_KEY_PREFIX = 'messageLabels';
const LABEL_MIGRATION_MARKER_PREFIX = 'labelKeywordsMigrated';

/**
 * Builds the storage slot key of an account's label metadata.
 *
 * Args:
 *   accountId: Account whose labels are addresses.
 *
 * Returns:
 *   The storage key of the account's label collection.
 */
function labelsStorageKey(accountId: string): string {
  return `${LABELS_KEY_PREFIX}:${accountId}`;
}

/**
 * Builds the storage slot key of an account's legacy message label map.
 *
 * Args:
 *   accountId: Account whose legacy assignments are addressed.
 *
 * Returns:
 *   The storage key of the legacy messageLabels slot.
 */
function legacyMessageLabelsStorageKey(accountId: string): string {
  return `${LEGACY_MESSAGE_LABELS_KEY_PREFIX}:${accountId}`;
}

/**
 * Builds the storage slot key recording the one-time label migration.
 *
 * Args:
 *   accountId: Account the migration belongs to.
 *
 * Returns:
 *   The storage key of the migration marker.
 */
function labelMigrationMarkerKey(accountId: string): string {
  return `${LABEL_MIGRATION_MARKER_PREFIX}:${accountId}`;
}

/**
 * Returns the keyword of a label, deriving one for pre-keyword metadata.
 *
 * Args:
 *   label: Stored label metadata.
 *
 * Returns:
 *   The keyword that carries the label on messages.
 */
export function labelKeyword(label: Label): string {
  return label.keyword && isLabelKeyword(label.keyword)
    ? label.keyword
    : labelKeywordFor(label.name, label.id);
}

/**
 * Restores missing or colliding keywords on stored labels.
 *
 * Args:
 *   stored: Raw value of the account's labels slot.
 *
 * Returns:
 *   The normalized labels and whether anything had to change.
 */
function normalizeLabels(stored: unknown): { labels: Label[]; changed: boolean } {
  if (!Array.isArray(stored)) {
    return { labels: [], changed: false };
  }

  const labels: Label[] = [];
  const taken = new Set<string>();
  let changed = false;

  for (const raw of stored) {
    if (!raw || typeof raw !== 'object' || typeof (raw as { id?: unknown }).id !== 'string') {
      changed = true;
      continue;
    }

    const record = raw as Partial<Label> & { id: string };
    const name = typeof record.name === 'string' ? record.name : record.id;
    const existingKeyword = typeof record.keyword === 'string' ? record.keyword : '';
    const usableKeyword =
      isLabelKeyword(existingKeyword) && !taken.has(existingKeyword.toLowerCase())
        ? existingKeyword
        : undefined;

    if (usableKeyword === undefined) {
      changed = true;
    }
    if (record.name !== name) {
      changed = true;
    }

    const keyword =
      usableKeyword ?? uniqueLabelKeyword(labelKeywordFor(name, record.id), taken);
    if (usableKeyword !== undefined) {
      taken.add(usableKeyword.toLowerCase());
    }

    labels.push({
      ...record,
      id: record.id,
      name,
      createdAt: record.createdAt ?? new Date(),
      updatedAt: record.updatedAt ?? new Date(),
      ...(record.deleting === true ? { deleting: true } : {}),
      ...(keyword !== existingKeyword ? { keyword } : {}),
    });
  }

  return { labels, changed };
}

/**
 * Loads an account's label metadata, backfilling keywords for legacy records.
 *
 * Args:
 *   accountId: Account whose labels are read.
 *
 * Returns:
 *   Label metadata with every label carrying a native JMAP keyword.
 */
/**
 * Runs a label keyword mutation while holding the per-account mutex.
 *
 * Deleting a label touches both metadata and the mail server, so assignments,
 * auto-sort, and migration share this lock with deletion to avoid writing a
 * keyword that deletion already removed.
 *
 * Args:
 *   accountId: Account whose label mutations are serialized.
 *   fn: Critical section that may await the mail server.
 *
 * Returns:
 *   Whatever the critical section returned.
 */
export async function withLabelMutationLock<T>(
  accountId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withInProcessLock(`mail-label-mutations:${accountId}`, fn);
}

/**
 * Loads an account's active label metadata without backfilling storage.
 *
 * Restore validation only needs normalized keywords before deciding whether to
 * write anything, so missing keywords must not be persisted here.
 *
 * Args:
 *   accountId: Account whose labels are read.
 *
 * Returns:
 *   Normalized active labels derived from the stored metadata.
 */
export async function loadLabelsReadOnly(accountId: string): Promise<Label[]> {
  const stored = await readStorage<unknown>(labelsStorageKey(accountId), []);
  return normalizeLabels(stored).labels.filter((label) => !label.deleting);
}

/**
 * Loads an account's active label metadata, backfilling legacy keywords.
 *
 * Labels marked as deleting stay hidden from active consumers until cleanup
 * finishes or fails, so no caller can assign a keyword being removed.
 *
 * Args:
 *   accountId: Account whose labels are read.
 *
 * Returns:
 *   Active label metadata with every label carrying a native JMAP keyword.
 */
export async function loadLabels(accountId: string): Promise<Label[]> {
  const key = labelsStorageKey(accountId);
  const stored = await readStorage<unknown>(key, []);
  const normalized = normalizeLabels(stored);
  if (!normalized.changed) {
    return normalized.labels.filter((label) => !label.deleting);
  }

  return withStorageLock(key, async () => {
    const currentStored = await readStorage<unknown>(key, []);
    const current = normalizeLabels(currentStored);
    if (current.changed) {
      await writeStorage(key, current.labels);
    }
    return current.labels.filter((label) => !label.deleting);
  });
}

/**
 * Hides a label from active metadata while its keyword is removed remotely.
 *
 * Args:
 *   accountId: Account that owns the label.
 *   labelId: Label being deleted.
 *
 * Returns:
 *   The label metadata including its keyword, or null when it does not exist.
 */
export async function markLabelDeleting(
  accountId: string,
  labelId: string,
): Promise<Label | null> {
  const key = labelsStorageKey(accountId);
  return withStorageLock(key, async () => {
    const labels = normalizeLabels(await readStorage<unknown>(key, [])).labels;
    const index = labels.findIndex((label) => label.id === labelId);
    if (index === -1) {
      return null;
    }

    const marked: Label = { ...labels[index]!, deleting: true, updatedAt: new Date() };
    labels[index] = marked;
    await writeStorage(key, labels);
    return marked;
  });
}

/**
 * Restores a label after its remote keyword cleanup failed.
 *
 * Args:
 *   accountId: Account that owns the label.
 *   labelId: Label whose pending deletion failed.
 *
 * Returns:
 *   The restored active label, or null when the label no longer exists.
 */
export async function clearLabelDeleting(
  accountId: string,
  labelId: string,
): Promise<Label | null> {
  const key = labelsStorageKey(accountId);
  return withStorageLock(key, async () => {
    const labels = normalizeLabels(await readStorage<unknown>(key, [])).labels;
    const index = labels.findIndex((label) => label.id === labelId);
    if (index === -1) {
      return null;
    }

    const { deleting: _deleting, ...rest } = labels[index]!;
    const restored: Label = { ...rest, updatedAt: new Date() };
    labels[index] = restored;
    await writeStorage(key, labels);
    return restored;
  });
}

const deletingResumeInFlight = new Map<string, Promise<void>>();
const DELETING_RESUME_READ_WAIT_MS = 1500;

/**
 * Resumes remote keyword cleanup for labels left in deleting state.
 *
 * A server restart during DELETE can leave a label hidden in storage. The
 * cleanup is idempotent and deduplicated per account, so any later request can
 * safely finish it or restore the label when the server is still unavailable.
 *
 * Args:
 *   accountId: Account whose pending deletions are resumed.
 *   provider: Provider that removes the label keywords from messages.
 *
 * Returns:
 *   A promise that settles when the cleanup pass finishes.
 */
export function resumeDeletingLabels(
  accountId: string,
  provider: MailProvider,
): Promise<void> {
  const existing = deletingResumeInFlight.get(accountId);
  if (existing) {
    return existing;
  }

  let run: Promise<void>;
  run = runDeletingLabelResume(accountId, provider).then(
    () => {
      if (deletingResumeInFlight.get(accountId) === run) {
        deletingResumeInFlight.delete(accountId);
      }
    },
    (error) => {
      if (deletingResumeInFlight.get(accountId) === run) {
        deletingResumeInFlight.delete(accountId);
      }
      logger.warn('[labels] Failed to resume label deletion cleanup', {
        accountId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
  deletingResumeInFlight.set(accountId, run);
  return run;
}

/**
 * Waits for pending label deletion cleanup only within a reader budget.
 *
 * A slow mail server must not hold up label listing; cleanup keeps running in
 * the background and the hidden label stays hidden until it completes.
 *
 * Args:
 *   accountId: Account whose pending deletions are resumed.
 *   provider: Provider that removes label keywords from messages.
 *   timeoutMs: Maximum time the caller waits for the cleanup pass.
 */
export async function waitForDeletingLabelResume(
  accountId: string,
  provider: MailProvider,
  timeoutMs: number = DELETING_RESUME_READ_WAIT_MS,
): Promise<void> {
  const resumption = resumeDeletingLabels(accountId, provider);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([resumption, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Performs one pass over labels left in deleting state.
 *
 * Args:
 *   accountId: Account whose pending deletions are cleaned up.
 *   provider: Provider that removes the label keywords from messages.
 */
async function runDeletingLabelResume(
  accountId: string,
  provider: MailProvider,
): Promise<void> {
  const key = labelsStorageKey(accountId);
  const snapshot = normalizeLabels(await readStorage<unknown>(key, []));
  if (!snapshot.labels.some((label) => label.deleting)) {
    return;
  }

  await withLabelMutationLock(accountId, async () => {
    const pending = normalizeLabels(await readStorage<unknown>(key, [])).labels.filter(
      (label) => label.deleting,
    );
    for (const label of pending) {
      try {
        await provider.removeKeywordFromMessages(accountId, labelKeyword(label));
        await removeLabel(accountId, label.id);
      } catch (error) {
        logger.warn('[labels] Failed to finish pending label deletion', {
          accountId,
          labelId: label.id,
          error: error instanceof Error ? error.message : String(error),
        });
        try {
          await clearLabelDeleting(accountId, label.id);
        } catch (restoreError) {
          logger.warn('[labels] Failed to restore label after cleanup failure', {
            accountId,
            labelId: label.id,
            error: restoreError instanceof Error ? restoreError.message : String(restoreError),
          });
        }
      }
    }
  });
}

/**
 * Creates a label with a keyword unique among the account's labels.
 *
 * Args:
 *   accountId: Account that owns the label.
 *   input: Name and color from the label editor.
 *
 * Returns:
 *   The stored label metadata.
 */
export async function createLabel(
  accountId: string,
  input: { name: string; color?: string },
): Promise<Label> {
  const key = labelsStorageKey(accountId);
  return withStorageLock(key, async () => {
    const labels = normalizeLabels(await readStorage<unknown>(key, [])).labels;
    const id = `label_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const taken = new Set(
      labels
        .map((label) => label.keyword?.toLowerCase())
        .filter((keyword): keyword is string => Boolean(keyword)),
    );
    const keyword = uniqueLabelKeyword(labelKeywordFor(input.name, id), taken);
    const now = new Date();
    const label: Label = {
      id,
      name: input.name,
      color: input.color,
      keyword,
      createdAt: now,
      updatedAt: now,
    };

    labels.push(label);
    await writeStorage(key, labels);
    return label;
  });
}

/**
 * Updates a label's display metadata while keeping its keyword stable.
 *
 * Args:
 *   accountId: Account that owns the label.
 *   labelId: Label to update.
 *   updates: New display fields.
 *
 * Returns:
 *   The updated label, or null when the label does not exist.
 */
export async function updateLabel(
  accountId: string,
  labelId: string,
  updates: { name?: string; color?: string },
): Promise<Label | null> {
  const key = labelsStorageKey(accountId);
  return withStorageLock(key, async () => {
    const labels = normalizeLabels(await readStorage<unknown>(key, [])).labels;
    const index = labels.findIndex((label) => label.id === labelId && !label.deleting);
    if (index === -1) {
      return null;
    }

    const updated: Label = {
      ...labels[index]!,
      ...updates,
      updatedAt: new Date(),
    };
    labels[index] = updated;
    await writeStorage(key, labels);
    return updated;
  });
}

/**
 * Removes a label from the account's metadata.
 *
 * Args:
 *   accountId: Account that owns the label.
 *   labelId: Label to remove.
 *
 * Returns:
 *   The removed label, or null when it did not exist.
 */
export async function removeLabel(accountId: string, labelId: string): Promise<Label | null> {
  const key = labelsStorageKey(accountId);
  return withStorageLock(key, async () => {
    const labels = normalizeLabels(await readStorage<unknown>(key, [])).labels;
    const removed = labels.find((label) => label.id === labelId) ?? null;
    if (!removed) {
      return null;
    }

    await writeStorage(
      key,
      labels.filter((label) => label.id !== labelId),
    );
    return removed;
  });
}

/**
 * Removes keywords whose label disappeared while a write was in flight.
 *
 * Deletion marks a label as deleting before cleaning the server, so a writer
 * in another process still holding a pre-deletion snapshot drops its keyword
 * instead of leaving it on the message after cleanup.
 *
 * Args:
 *   accountId: Account that owns the labels.
 *   provider: Provider that removes stale keywords from the message.
 *   messageId: Message that was just patched.
 *   keywords: Label keywords that were added by the in-flight write.
 */
export async function removeInactiveLabelKeywords(
  accountId: string,
  provider: MailProvider,
  messageId: string,
  keywords: string[],
): Promise<void> {
  if (keywords.length === 0) {
    return;
  }
  const active = new Set((await loadLabels(accountId)).map((label) => labelKeyword(label)));
  const stale = keywords.filter((keyword) => !active.has(keyword));
  if (stale.length > 0) {
    await provider.updateMessageKeywords(accountId, messageId, { add: [], remove: stale });
  }
}

/**
 * Maps a message's native keywords onto the account's label ids.
 *
 * Args:
 *   keywords: `Email.keywords` map of the message.
 *   labels: Account label metadata.
 *
 * Returns:
 *   Ids of the labels whose keyword is set on the message, in label order.
 */
export function labelsFromKeywords(
  keywords: Record<string, boolean> | undefined,
  labels: Label[],
): string[] {
  if (!keywords) return [];

  const active = new Set(
    Object.entries(keywords)
      .filter(([, value]) => value === true)
      .map(([keyword]) => keyword),
  );
  if (active.size === 0) return [];

  return labels
    .filter((label) => active.has(labelKeyword(label)))
    .map((label) => label.id);
}

/**
 * Resolves an exact tag reference before considering comma-separated values.
 *
 * Args:
 *   value: Label id, display name, or keyword from a search condition.
 *   labels: Account label metadata.
 *
 * Returns:
 *   The label's keyword, or undefined when no label or explicit keyword
 *   matches the whole value.
 */
function resolveExactLabelKeyword(value: string, labels: Label[]): string | undefined {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();

  const byId = labels.find((label) => label.id === trimmed);
  if (byId) {
    return labelKeyword(byId);
  }

  if (isLabelKeyword(trimmed)) {
    const byExplicitKeyword = labels.find(
      (label) => labelKeyword(label).toLowerCase() === lower,
    );
    return byExplicitKeyword ? labelKeyword(byExplicitKeyword) : trimmed;
  }

  const byName = labels.find((label) => label.name.toLowerCase() === lower);
  return byName ? labelKeyword(byName) : undefined;
}

/**
 * Resolves one tag value against the account's label metadata.
 *
 * Args:
 *   value: Label id, display name, or keyword from a search condition.
 *   labels: Account label metadata.
 *
 * Returns:
 *   The label's keyword, or the original value when no label matches.
 */
export function resolveLabelKeywordValue(value: string, labels: Label[]): string {
  const exactKeyword = resolveExactLabelKeyword(value, labels);
  if (exactKeyword !== undefined) return exactKeyword;

  const derived = labelKeywordFromTagValue(value).toLowerCase();
  const byDerivedKeyword = labels.find(
    (label) => labelKeyword(label).toLowerCase() === derived,
  );
  return byDerivedKeyword ? labelKeyword(byDerivedKeyword) : value;
}

/**
 * Resolves the tag values of one filter condition against label metadata.
 *
 * An exact label name wins over comma splitting so a quoted label like
 * `Acme, Inc.` stays one keyword; otherwise a comma list becomes an array of
 * keywords that both JMAP search and auto-sort consume.
 *
 * Args:
 *   condition: Filter condition to inspect.
 *   labels: Account label metadata.
 *
 * Returns:
 *   The condition with tag values resolved to native keywords.
 */
function resolveLabelCondition(condition: FilterCondition, labels: Label[]): FilterCondition {
  if (condition.field !== 'tags') {
    return condition;
  }

  if (Array.isArray(condition.value)) {
    const value = condition.value.map((entry) =>
      typeof entry === 'string' ? resolveLabelKeywordValue(entry, labels) : entry,
    );
    return { ...condition, value };
  }
  if (typeof condition.value === 'string') {
    const exactValue = resolveExactLabelKeyword(condition.value, labels);
    if (exactValue !== undefined) {
      return { ...condition, value: exactValue };
    }
    const entries = condition.value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (entries.length > 1) {
      const value = entries.map((entry) => resolveLabelKeywordValue(entry, labels));
      return { ...condition, value };
    }
    return { ...condition, value: resolveLabelKeywordValue(condition.value, labels) };
  }
  return condition;
}

/**
 * Rewrites label-name tag conditions of a filter into native keywords.
 *
 * Args:
 *   group: Parsed filter group.
 *   labels: Account label metadata.
 *
 * Returns:
 *   The filter group with tag values resolved to label keywords.
 */
export function resolveLabelFilterGroup(group: FilterGroup, labels: Label[]): FilterGroup {
  const conditions = group.conditions.map((condition) =>
    resolveLabelCondition(condition, labels),
  );
  const groups = group.groups?.map((subGroup) => resolveLabelFilterGroup(subGroup, labels));
  return {
    ...group,
    conditions,
    ...(groups ? { groups } : {}),
  };
}

/**
 * Tells whether a filter group searches on labels.
 *
 * Args:
 *   group: Filter group to inspect.
 *
 * Returns:
 *   True when any condition uses the tags field.
 */
export function hasTagsCondition(group: FilterGroup | undefined): boolean {
  if (!group) return false;
  return (
    group.conditions.some((condition) => condition.field === 'tags') ||
    (group.groups?.some((subGroup) => hasTagsCondition(subGroup)) ?? false)
  );
}

/**
 * Resolves label tag values in a message filter before it reaches the provider.
 *
 * Args:
 *   messageFilter: Filter sent by the mail workspace.
 *   labels: Account label metadata.
 *
 * Returns:
 *   The filter with label references resolved, or the input when it has none.
 */
export function resolveLabelSearchFilter(
  messageFilter: MessageFilter | undefined,
  labels: Label[],
): MessageFilter | undefined {
  if (!messageFilter?.filterGroup || !hasTagsCondition(messageFilter.filterGroup)) {
    return messageFilter;
  }

  return {
    ...messageFilter,
    filterGroup: resolveLabelFilterGroup(messageFilter.filterGroup, labels),
  };
}

export { labelMigrationMarkerKey, legacyMessageLabelsStorageKey };
