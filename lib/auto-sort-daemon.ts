import { getMailProviderForAccount } from '@/lib/get-provider';
import { processNewMessage } from '@/lib/process-new-message';
import { sendPushNotification } from '@/lib/ntfy';
import { OAuthTokenStore } from '@/lib/oauth-token-store';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';
import {
  isAutoSortAccountPaused,
  listPausedAutoSortAccounts,
  pauseAutoSortAccount,
  resumeAutoSortAccount,
} from '@/lib/auto-sort-pause';
import { claimNextPendingJob, markJobCompleted, markJobFailed, updateJob, cleanupOldJobs, resetStuckProcessingJobs, type FilterJob } from '@/lib/filter-job-queue';
import { readStorage, writeStorage, withStorageLock } from '@/lib/storage';
import { loadRules } from '@/lib/filter-rules-store';
import type { AutoSortRule, FilterGroup } from '@/lib/types';
import { checkMessageMatchesRule, applyRuleActions } from '@/lib/apply-auto-sort-rules';
import type { MailProvider } from '@/providers/mail-provider';
import type { Folder } from '@/lib/types';
import { logger } from '@/lib/logger';
import { ensureLegacyAutoSortSieveCleanup } from '@/lib/legacy-auto-sort-sieve';

type Unsubscribe = () => void;

declare global {
  var __autoSortDaemonStarted: boolean | undefined;
  var __autoSortDaemonUnsubscribes: Map<string, Unsubscribe> | undefined;
  var __autoSortDaemonQueues: Map<string, Array<() => Promise<void>>> | undefined;
  var __autoSortDaemonProcessing: Map<string, boolean> | undefined;
  var __autoSortDaemonQueueTokens: Map<string, object> | undefined;
  var __autoSortDaemonAccountGenerations: Map<string, object> | undefined;
}

function queueTokens(): Map<string, object> {
  if (!globalThis.__autoSortDaemonQueueTokens) {
    globalThis.__autoSortDaemonQueueTokens = new Map();
  }
  return globalThis.__autoSortDaemonQueueTokens;
}

function accountGenerations(): Map<string, object> {
  if (!globalThis.__autoSortDaemonAccountGenerations) {
    globalThis.__autoSortDaemonAccountGenerations = new Map();
  }
  return globalThis.__autoSortDaemonAccountGenerations;
}

function isRateLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes('429') || msg.toLowerCase().includes('too many');
}

const EXCLUDED_FOLDER_ROLES = new Set(['sent', 'trash', 'drafts']);

// v2: previous implementation could mark messages as "sent" before the actual
// HTTP call succeeded, which could permanently suppress notifications.
// Use a new key to avoid legacy false-positives.
const PUSH_SENT_KEY = 'pushSentMessages_v2';
const PUSH_SENT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const PUSH_SENT_MAX = 20_000;
const PUSH_INFLIGHT_KEY = 'pushInFlightMessages_v2';
const PUSH_INFLIGHT_TTL_MS = 2 * 60 * 1000; // 2 minutes

// A burst of new messages must not grow the in-memory queue without bound.
// Events that do not fit are deferred, and spilled to disk once those are full.
const MAX_QUEUED_TASKS_PER_ACCOUNT = 200;

// Folders change rarely, but they do change: a folder created after the watcher
// started would otherwise keep its old role forever.
const FOLDER_CACHE_TTL_MS = 5 * 60 * 1000;

interface FolderCache {
  rolesById: Map<string, string>;
  namesById: Map<string, string>;
  fetchedAt: number;
}

interface IncomingMessageEvent {
  messageId: string;
  folderId: string;
  /** Set once the message has been sorted, so a push retry does not sort again. */
  sorted?: boolean;
}

/**
 * Processes one incoming message.
 *
 * The extra flag is set only for events recovered from the disk spill slot: they
 * were received before the current daemon start, never got their push, and
 * record their progress in the slot.
 */
type NewMessageHandler = (
  event: IncomingMessageEvent,
  options?: { spilled?: boolean }
) => Promise<void>;

// Messages that arrived while the queue was full. They are replayed once the
// queue drains, so a burst costs neither sorting nor push notifications.
const MAX_DEFERRED_EVENTS_PER_ACCOUNT = 2_000;

// Slot holding the events that overflowed even the deferred buffer, so memory
// stays bounded while no message is lost.
const SPILLED_EVENTS_KEY_PREFIX = 'autoSortOverflowEvents';

// Every failed attempt pauses the queue processor, so the limit spans roughly a
// minute of a temporary outage; past it the periodic full scan is what picks the
// message up again.
const MAX_SPILLED_EVENT_ATTEMPTS = 10;

declare global {
  var __autoSortDaemonFolderCache: Map<string, FolderCache> | undefined;
  var __autoSortDaemonDeferredEvents: Map<string, IncomingMessageEvent[]> | undefined;
  var __autoSortDaemonMessageHandlers: Map<string, NewMessageHandler> | undefined;
  var __autoSortDaemonSpilledBacklog: Set<string> | undefined;
  var __autoSortDaemonSpilledAttempts: Map<string, number> | undefined;
}

function deferredEventsStore(): Map<string, IncomingMessageEvent[]> {
  if (!globalThis.__autoSortDaemonDeferredEvents) {
    globalThis.__autoSortDaemonDeferredEvents = new Map();
  }
  return globalThis.__autoSortDaemonDeferredEvents;
}

function messageHandlerStore(): Map<string, NewMessageHandler> {
  if (!globalThis.__autoSortDaemonMessageHandlers) {
    globalThis.__autoSortDaemonMessageHandlers = new Map();
  }
  return globalThis.__autoSortDaemonMessageHandlers;
}

function spilledBacklogStore(): Set<string> {
  if (!globalThis.__autoSortDaemonSpilledBacklog) {
    globalThis.__autoSortDaemonSpilledBacklog = new Set();
  }
  return globalThis.__autoSortDaemonSpilledBacklog;
}

function spilledAttemptsStore(): Map<string, number> {
  if (!globalThis.__autoSortDaemonSpilledAttempts) {
    globalThis.__autoSortDaemonSpilledAttempts = new Map();
  }
  return globalThis.__autoSortDaemonSpilledAttempts;
}

/**
 * Counts one failed attempt at a spilled event.
 *
 * Args:
 *   accountId: Account the event belongs to.
 *   messageId: Id of the event that just failed.
 *
 * Returns:
 *   How many attempts the event has cost so far.
 */
function countSpilledAttempt(accountId: string, messageId: string): number {
  const key = `${accountId}:${messageId}`;
  const attempts = (spilledAttemptsStore().get(key) ?? 0) + 1;
  spilledAttemptsStore().set(key, attempts);
  return attempts;
}

/**
 * Forgets the attempts of an event that left the spill slot.
 *
 * Args:
 *   accountId: Account the event belonged to.
 *   messageId: Id of the event that is gone.
 */
function forgetSpilledAttempts(accountId: string, messageId: string): void {
  spilledAttemptsStore().delete(`${accountId}:${messageId}`);
}

function spilledEventsKey(accountId: string): string {
  return `${SPILLED_EVENTS_KEY_PREFIX}:${accountId}`;
}

/**
 * Reads the spill slot of one account.
 *
 * The slot is JSON on disk, so a hand-edited or truncated file is treated as
 * empty instead of crashing the drain.
 *
 * Args:
 *   accountId: Account whose slot is read.
 *
 * Returns:
 *   The spilled events in arrival order.
 */
async function readSpilledSlot(accountId: string): Promise<IncomingMessageEvent[]> {
  const stored = await readStorage<IncomingMessageEvent[]>(spilledEventsKey(accountId), []);
  return Array.isArray(stored) ? stored : [];
}

/**
 * Writes one overflowing event to the account's spill slot.
 *
 * The slot is read and written under the storage lock, and an event is kept
 * once per message id, so a redelivered event is not stored twice.
 *
 * Args:
 *   accountId: Account the event belongs to.
 *   event: Message and the folder it was seen in.
 */
async function spillEvent(accountId: string, event: IncomingMessageEvent): Promise<void> {
  const key = spilledEventsKey(accountId);

  await withStorageLock(key, async () => {
    const stored = await readSpilledSlot(accountId);
    if (stored.some((item) => item.messageId === event.messageId)) {
      return;
    }

    stored.push({ messageId: event.messageId, folderId: event.folderId });
    await writeStorage(key, stored);
  });

  spilledBacklogStore().add(accountId);
}

/**
 * Reads the next spilled batch without removing it.
 *
 * An event leaves the slot only once it has been handled, so a crash in the
 * middle keeps it for the next drain.
 *
 * Args:
 *   accountId: Account whose spilled events are read.
 *
 * Returns:
 *   The events in arrival order; empty when nothing is spilled.
 */
async function readSpilledEvents(accountId: string): Promise<IncomingMessageEvent[]> {
  const key = spilledEventsKey(accountId);

  return withStorageLock(key, async () => {
    const stored = await readSpilledSlot(accountId);
    if (stored.length === 0) {
      spilledBacklogStore().delete(accountId);
      return [];
    }

    return stored.slice(0, MAX_QUEUED_TASKS_PER_ACCOUNT);
  });
}

/**
 * Drops one handled event from the account's spill slot.
 *
 * Args:
 *   accountId: Account the event belongs to.
 *   messageId: Id of the event that has been handled.
 */
async function removeSpilledEvent(accountId: string, messageId: string): Promise<void> {
  const key = spilledEventsKey(accountId);

  await withStorageLock(key, async () => {
    const stored = await readSpilledSlot(accountId);
    const remaining = stored.filter((item) => item.messageId !== messageId);
    if (remaining.length === stored.length) {
      return;
    }

    await writeStorage(key, remaining);
    if (remaining.length === 0) {
      spilledBacklogStore().delete(accountId);
    }
  });
}

/**
 * Records that a spilled event has been sorted.
 *
 * The push may fail after the sorting succeeded; without this marker the retry
 * would apply the rules to the message a second time.
 *
 * Args:
 *   accountId: Account the event belongs to.
 *   messageId: Id of the event that was sorted.
 */
async function markSpilledEventSorted(accountId: string, messageId: string): Promise<void> {
  const key = spilledEventsKey(accountId);

  await withStorageLock(key, async () => {
    const stored = await readSpilledSlot(accountId);
    const event = stored.find((item) => item.messageId === messageId);
    if (!event || event.sorted) {
      return;
    }

    event.sorted = true;
    await writeStorage(key, stored);
  });
}

/**
 * Tells whether a message now sits in a folder auto-sort must never touch.
 *
 * An event queued minutes ago may have been moved into trash, sent or drafts by
 * the user meanwhile, so the folder list from the event is not enough.
 *
 * Args:
 *   accountId: Account the message belongs to.
 *   folderIds: Mailboxes the provider reports for the message.
 *
 * Returns:
 *   True when any of those mailboxes has a system role.
 */
function sitsInSystemFolder(accountId: string, folderIds: string[] | undefined): boolean {
  const roles = folderCacheStore().get(accountId)?.rolesById;
  if (!roles || !folderIds?.length) {
    return false;
  }

  return folderIds.some((folderId) => {
    const role = roles.get(folderId);
    return role !== undefined && EXCLUDED_FOLDER_ROLES.has(role);
  });
}

function cleanupPushSentMap(map: Record<string, number>): Record<string, number> {
  const now = Date.now();
  const cutoff = now - PUSH_SENT_TTL_MS;
  const entries = Object.entries(map)
    .filter(([, ts]) => typeof ts === 'number' && ts > cutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, PUSH_SENT_MAX);
  const cleaned: Record<string, number> = {};
  for (const [k, ts] of entries) cleaned[k] = ts;
  return cleaned;
}

function cleanupInFlightMap(map: Record<string, number>): Record<string, number> {
  const now = Date.now();
  const cutoff = now - PUSH_INFLIGHT_TTL_MS;
  const entries = Object.entries(map)
    .filter(([, ts]) => typeof ts === 'number' && ts > cutoff)
    .sort((a, b) => b[1] - a[1]);
  const cleaned: Record<string, number> = {};
  for (const [k, ts] of entries) cleaned[k] = ts;
  return cleaned;
}

async function acquirePushLock(key: string): Promise<boolean> {
  // Both maps are read inside the lock: a copy cached outside it could predate
  // another worker's claim and let the same message be pushed twice.
  return withStorageLock([PUSH_SENT_KEY, PUSH_INFLIGHT_KEY], async () => {
    const sent = await readStorage<Record<string, number>>(PUSH_SENT_KEY, {});
    const sentTs = sent[key];
    if (typeof sentTs === 'number' && Date.now() - sentTs < PUSH_SENT_TTL_MS) {
      return false;
    }

    const inFlight = cleanupInFlightMap(await readStorage<Record<string, number>>(PUSH_INFLIGHT_KEY, {}));
    const lockTs = inFlight[key];
    if (typeof lockTs === 'number' && Date.now() - lockTs < PUSH_INFLIGHT_TTL_MS) {
      return false;
    }

    inFlight[key] = Date.now();
    await writeStorage(PUSH_INFLIGHT_KEY, inFlight);
    return true;
  });
}

async function markPushSent(key: string): Promise<void> {
  await withStorageLock([PUSH_SENT_KEY, PUSH_INFLIGHT_KEY], async () => {
    const sent = await readStorage<Record<string, number>>(PUSH_SENT_KEY, {});
    sent[key] = Date.now();
    await writeStorage(PUSH_SENT_KEY, cleanupPushSentMap(sent));

    const inFlight = cleanupInFlightMap(await readStorage<Record<string, number>>(PUSH_INFLIGHT_KEY, {}));
    if (key in inFlight) {
      delete inFlight[key];
      await writeStorage(PUSH_INFLIGHT_KEY, inFlight);
    }
  });
}

async function releasePushLock(key: string): Promise<void> {
  await withStorageLock(PUSH_INFLIGHT_KEY, async () => {
    const inFlight = cleanupInFlightMap(await readStorage<Record<string, number>>(PUSH_INFLIGHT_KEY, {}));
    if (!(key in inFlight)) {
      return;
    }
    delete inFlight[key];
    await writeStorage(PUSH_INFLIGHT_KEY, inFlight);
  });
}

function folderCacheStore(): Map<string, FolderCache> {
  if (!globalThis.__autoSortDaemonFolderCache) {
    globalThis.__autoSortDaemonFolderCache = new Map();
  }
  return globalThis.__autoSortDaemonFolderCache;
}

/**
 * Loads the folder list of one account into the shared cache.
 *
 * A failed load is not fatal: events are still processed, only without role
 * and name filtering, and the next refresh tries again. An account with no
 * entry at all gets an empty one so that the refresh does not skip it.
 *
 * Args:
 *   accountId: Account whose folders are loaded.
 *   provider: Provider of that account.
 */
async function loadFolderCache(accountId: string, provider: MailProvider): Promise<void> {
  try {
    await fetchFolderCache(accountId, provider);
  } catch (e) {
    logger.error('[auto-sort-daemon] Failed to load folders for account:', accountId, e);
    if (!folderCacheStore().has(accountId)) {
      folderCacheStore().set(accountId, { rolesById: new Map(), namesById: new Map(), fetchedAt: 0 });
    }
  }
}

/**
 * Fetches the folder list of one account and stores it in the shared cache.
 *
 * Unlike `loadFolderCache` this lets a failure through, so a caller that cannot
 * proceed without the roles knows the cache is still unknown.
 *
 * Args:
 *   accountId: Account whose folders are loaded.
 *   provider: Provider of that account.
 */
async function fetchFolderCache(accountId: string, provider: MailProvider): Promise<void> {
  const folders = await provider.getFolders(accountId);
  folderCacheStore().set(accountId, {
    rolesById: new Map(folders.map((f) => [f.id, f.role])),
    namesById: new Map(folders.map((f) => [f.id, f.name])),
    fetchedAt: Date.now(),
  });
}

/**
 * Makes the folder roles of an account known before they are used as a filter.
 *
 * A failed start leaves the cache empty; deciding without the roles would sort
 * a message the user has moved into trash or drafts. The error is therefore
 * passed on, and a spilled event stays on disk for a later attempt.
 *
 * Args:
 *   accountId: Account the message belongs to.
 *   provider: Provider of that account.
 */
async function ensureFolderRoles(accountId: string, provider: MailProvider): Promise<void> {
  if ((folderCacheStore().get(accountId)?.rolesById.size ?? 0) > 0) {
    return;
  }

  await fetchFolderCache(accountId, provider);
}

/** Reloads the folder cache of every watched account whose entry has expired. */
async function refreshFolderCaches(): Promise<void> {
  for (const [accountId, cache] of folderCacheStore()) {
    if (Date.now() - cache.fetchedAt < FOLDER_CACHE_TTL_MS) {
      continue;
    }
    await loadFolderCache(accountId, getMailProviderForAccount(accountId));
  }
}

// Backwards-compatible name (used below): kept as wrapper.
async function reservePushOnce(key: string): Promise<boolean> {
  return acquirePushLock(key);
}

function isDeletedFolderName(name: string | undefined): boolean {
  if (!name) return false;
  const n = name.toLowerCase();
  return n.includes('deleted');
}

function resolveDestinationFolderId(
  rule: Pick<AutoSortRule, 'actions'>,
  folders: Folder[]
): { destinationFolderId: string | null; hasOnlyMoveAction: boolean } {
  const moveToFolderAction = rule.actions.find((a) => a.type === 'moveToFolder');
  let destinationFolderId: string | null = null;

  if (moveToFolderAction && moveToFolderAction.type === 'moveToFolder' && moveToFolderAction.folderId) {
    destinationFolderId = moveToFolderAction.folderId;

    if (destinationFolderId === 'inbox' || destinationFolderId === 'sent' || destinationFolderId === 'drafts' || destinationFolderId === 'trash' || destinationFolderId === 'spam') {
      const destinationFolder = folders.find((f) => f.role === destinationFolderId);
      if (destinationFolder) {
        destinationFolderId = destinationFolder.id;
      }
    }
  }

  const hasOnlyMoveAction = rule.actions.length === 1 && moveToFolderAction != null;
  return { destinationFolderId, hasOnlyMoveAction };
}

function foldersToScan(
  folders: Folder[],
  destinationFolderId: string | null,
  hasOnlyMoveAction: boolean
): Folder[] {
  return folders.filter((f) => {
    if (f.role === 'trash' || f.role === 'sent' || f.role === 'drafts') {
      return false;
    }
    if (isDeletedFolderName(f.name)) {
      return false;
    }
    if (hasOnlyMoveAction && destinationFolderId && f.id === destinationFolderId) {
      return false;
    }
    return true;
  });
}

// Scans every relevant folder and returns every message id matching `conditions`,
// grouped by the folder it currently lives in. Shared by the real apply job and
// the read-only preview job so "how many will this affect" and "what actually got
// affected" always run the exact same scan and the exact same matcher.
async function scanMatchingMessages(
  jobId: string,
  provider: MailProvider,
  accountId: string,
  conditions: FilterGroup,
  foldersToSearch: Folder[]
): Promise<{ matchesByFolder: Map<string, string[]>; totalProcessed: number }> {
  const matchesByFolder = new Map<string, string[]>();
  let totalProcessed = 0;
  // checkMessageMatchesRule only reads rule.conditions/rule.enabled/rule.name (in
  // its error path) — a minimal stand-in avoids requiring a full persisted
  // AutoSortRule for preview jobs.
  const ruleStub: AutoSortRule = {
    id: 'preview',
    name: 'preview',
    enabled: true,
    conditions,
    actions: [],
    priority: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  for (const folder of foldersToSearch) {
    try {
      logger.debug(`[auto-sort-daemon] Job ${jobId}: Scanning folder ${folder.name}`);

      let cursor: string | undefined;
      let hasMore = true;

      while (hasMore) {
        const result = await provider.getMessages(accountId, folder.id, {
          limit: 500,
          ...(cursor ? { cursor } : {}),
        });

        if (!result || !result.messages || result.messages.length === 0) {
          break;
        }

        const messages = result.messages;
        hasMore = !!result.nextCursor;
        cursor = result.nextCursor;

        const matchedIds: string[] = [];

        for (const message of messages) {
          try {
            const matches = await checkMessageMatchesRule(message, ruleStub, provider, accountId, folder.id);
            if (matches) {
              matchedIds.push(message.id);
            }
            totalProcessed++;
          } catch (error) {
            if (error instanceof OAuthReauthorizationRequiredError) {
              await pauseAccountForReauthorization(accountId);
              throw error;
            }
            logger.error(`[auto-sort-daemon] Job ${jobId}: Error checking message ${message.id}:`, error);
            if (isRateLimitError(error)) {
              await new Promise((resolve) => setTimeout(resolve, 2000));
            }
          }
        }

        if (matchedIds.length > 0) {
          const existing = matchesByFolder.get(folder.id) || [];
          matchesByFolder.set(folder.id, [...existing, ...matchedIds]);
        }

        // Delay between pages
        await new Promise((resolve) => setTimeout(resolve, 300));
      }

      // Delay between folders
      await new Promise((resolve) => setTimeout(resolve, 300));
    } catch (error) {
      if (error instanceof OAuthReauthorizationRequiredError) {
        await pauseAccountForReauthorization(accountId);
        throw error;
      }
      logger.error(`[auto-sort-daemon] Job ${jobId}: Error processing folder ${folder.id}:`, error);
      if (isRateLimitError(error)) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }

  return { matchesByFolder, totalProcessed };
}

const JOB_DEFER_RETRY_MS = 30_000;

async function processApplyJob(jobId: string, accountId: string, ruleId: string): Promise<void> {
  logger.debug(`[auto-sort-daemon] Processing filter job ${jobId} for rule ${ruleId}`);

  try {
    const provider = getMailProviderForAccount(accountId);
    if (!(await ensureLegacyAutoSortSieveCleanup(accountId, provider))) {
      logger.warn(
        `[auto-sort-daemon] Deferring job ${jobId}: legacy Sieve cleanup is not confirmed for ${accountId}`
      );
      await updateJob(jobId, {
        status: 'pending',
        startedAt: undefined,
        nextRetryAt: Date.now() + JOB_DEFER_RETRY_MS,
      });
      return;
    }

    const rules = (await loadRules(accountId)).filter((r) => r.enabled);
    const rule = rules.find((r) => r.id === ruleId);

    if (!rule) {
      throw new Error(`Rule ${ruleId} not found`);
    }

    if (!rule.enabled) {
      throw new Error(`Rule ${ruleId} is disabled`);
    }

    const folders = await provider.getFolders(accountId);
    const { destinationFolderId, hasOnlyMoveAction } = resolveDestinationFolderId(rule, folders);
    const nonMoveActions = rule.actions.filter((a) => a.type !== 'moveToFolder');
    const foldersToSearch = foldersToScan(folders, destinationFolderId, hasOnlyMoveAction);

    logger.debug(`[auto-sort-daemon] Job ${jobId}: Processing ${foldersToSearch.length} folders`);

    const { matchesByFolder, totalProcessed } = await scanMatchingMessages(
      jobId,
      provider,
      accountId,
      rule.conditions,
      foldersToSearch
    );

    let totalApplied = 0;
    const BATCH_MOVE_SIZE = 50;

    for (const [folderName, matchedIds] of matchesByFolder) {
      logger.debug(`[auto-sort-daemon] Job ${jobId}: ${matchedIds.length} messages matched in folder ${folderName}`);

      if (destinationFolderId) {
        for (let i = 0; i < matchedIds.length; i += BATCH_MOVE_SIZE) {
          const batch = matchedIds.slice(i, i + BATCH_MOVE_SIZE);
          try {
            await provider.bulkUpdateMessages(accountId, {
              ids: batch,
              action: 'move',
              payload: { folderId: destinationFolderId },
            });
            totalApplied += batch.length;
          } catch (error) {
            if (error instanceof OAuthReauthorizationRequiredError) {
              throw error;
            }
            logger.warn(`[auto-sort-daemon] Job ${jobId}: Batch move failed, falling back to individual:`, error);
            if (isRateLimitError(error)) {
              await new Promise((resolve) => setTimeout(resolve, 3000));
            }
            for (const id of batch) {
              try {
                await provider.bulkUpdateMessages(accountId, {
                  ids: [id],
                  action: 'move',
                  payload: { folderId: destinationFolderId },
                });
                totalApplied++;
              } catch (innerError) {
                if (innerError instanceof OAuthReauthorizationRequiredError) {
                  throw innerError;
                }
                logger.error(`[auto-sort-daemon] Job ${jobId}: Individual move failed for ${id}:`, innerError);
              }
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          }
          if (i + BATCH_MOVE_SIZE < matchedIds.length) {
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
        }
      }

      // Apply non-move actions individually (markRead, markImportant, etc.)
      if (nonMoveActions.length > 0) {
        const nonMoveRule: AutoSortRule = { ...rule, actions: nonMoveActions };
        for (const id of matchedIds) {
          try {
            await applyRuleActions(id, nonMoveRule, provider, accountId);
            if (!destinationFolderId) {
              totalApplied++;
            }
          } catch (error) {
            if (error instanceof OAuthReauthorizationRequiredError) {
              throw error;
            }
            logger.error(`[auto-sort-daemon] Job ${jobId}: Error applying non-move action for ${id}:`, error);
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
    }

    await markJobCompleted(jobId, { processed: totalProcessed, total: totalProcessed });
    logger.debug(`[auto-sort-daemon] Job ${jobId} completed: ${totalApplied} actions applied out of ${totalProcessed} messages`);
  } catch (error) {
    if (error instanceof OAuthReauthorizationRequiredError) {
      await pauseAccountForReauthorization(accountId);
    }
    const errorDetail = error instanceof Error ? error.message : String(error);
    logger.error(`[auto-sort-daemon] Job ${jobId} failed:`, errorDetail);
    await markJobFailed(jobId, 'Failed to process filter job');
  }
}

async function processPreviewJob(jobId: string, accountId: string, conditions: FilterGroup): Promise<void> {
  logger.debug(`[auto-sort-daemon] Processing preview job ${jobId}`);

  try {
    const provider = getMailProviderForAccount(accountId);

    const folders = await provider.getFolders(accountId);
    // A preview has no destination folder yet (the draft may not even have an
    // action configured), so only the trash/sent/drafts exclusion applies.
    const foldersToSearch = foldersToScan(folders, null, false);

    logger.debug(`[auto-sort-daemon] Job ${jobId}: Previewing across ${foldersToSearch.length} folders`);

    const { matchesByFolder, totalProcessed } = await scanMatchingMessages(
      jobId,
      provider,
      accountId,
      conditions,
      foldersToSearch
    );

    let matchedCount = 0;
    for (const ids of matchesByFolder.values()) {
      matchedCount += ids.length;
    }

    await markJobCompleted(jobId, { processed: totalProcessed, total: totalProcessed }, matchedCount);
    logger.debug(`[auto-sort-daemon] Preview job ${jobId} completed: ${matchedCount} messages matched out of ${totalProcessed}`);
  } catch (error) {
    if (error instanceof OAuthReauthorizationRequiredError) {
      await pauseAccountForReauthorization(accountId);
    }
    const errorDetail = error instanceof Error ? error.message : String(error);
    logger.error(`[auto-sort-daemon] Preview job ${jobId} failed:`, errorDetail);
    await markJobFailed(jobId, 'Failed to process filter job');
  }
}

async function processFilterJob(job: FilterJob): Promise<void> {
  if (job.mode === 'preview') {
    if (!job.previewConditions) {
      await markJobFailed(job.id, 'Preview job is missing conditions');
      return;
    }
    await processPreviewJob(job.id, job.accountId, job.previewConditions);
    return;
  }

  if (!job.ruleId) {
    await markJobFailed(job.id, 'Apply job is missing ruleId');
    return;
  }
  await processApplyJob(job.id, job.accountId, job.ruleId);
}

async function processJobQueue(): Promise<void> {
  try {
    // A worker can die between claiming a job and finishing it, and the claim
    // only expires with the lease. Checking on every poll returns such a job to
    // the queue without waiting for the next process start.
    const returned = await resetStuckProcessingJobs();
    if (returned > 0) {
      logger.warn(`[auto-sort-daemon] Returned ${returned} abandoned filter job(s) to the queue`);
    }

    // Claiming the job and marking it as processing share one lock, so two
    // daemons polling the queue cannot apply the same rule twice.
    const job = await claimNextPendingJob();

    if (!job) {
      return;
    }

    logger.debug(`[auto-sort-daemon] Processing job ${job.id}`);
    await processFilterJob(job);
  } catch (error) {
    logger.error('[auto-sort-daemon] Error processing job queue:', error);
  }
}

async function processQueue(accountId: string): Promise<void> {
  if (!globalThis.__autoSortDaemonQueues) {
    globalThis.__autoSortDaemonQueues = new Map();
  }
  if (!globalThis.__autoSortDaemonProcessing) {
    globalThis.__autoSortDaemonProcessing = new Map();
  }

  // If already processing, don't start another processor
  if (globalThis.__autoSortDaemonProcessing.get(accountId)) {
    return;
  }

  const processorToken = {};
  const tokens = queueTokens();
  const accountGeneration = accountGenerations().get(accountId);
  tokens.set(accountId, processorToken);
  globalThis.__autoSortDaemonProcessing.set(accountId, true);

  const queue = globalThis.__autoSortDaemonQueues.get(accountId) || [];
  globalThis.__autoSortDaemonQueues.set(accountId, queue);
  const isCurrentProcessor = () =>
    tokens.get(accountId) === processorToken &&
    globalThis.__autoSortDaemonQueues?.get(accountId) === queue;

  let restart = false;
  try {
    for (;;) {
      if (!isCurrentProcessor()) {
        break;
      }

      let task = queue.shift();
      if (!task) {
        try {
          task = await takeDeferredTask(accountId, queue, isCurrentProcessor);
        } catch (error) {
          if (!isCurrentProcessor()) {
            break;
          }
          // A failing backlog read must not take the processor down with it, but
          // the disk backlog would otherwise wait for the next new message.
          logger.error('[auto-sort-daemon] Failed to read the deferred backlog:', error);
          setTimeout(() => {
            // A pause or account removal while the retry is waiting must not
            // leave a fresh queue behind for an account nobody watches.
            if (accountGenerations().get(accountId) !== accountGeneration) {
              return;
            }
            if (globalThis.__autoSortDaemonQueues?.get(accountId) !== queue) {
              return;
            }
            void processQueue(accountId);
          }, 5_000).unref?.();
          break;
        }
      }
      if (!isCurrentProcessor()) {
        break;
      }
      if (!task) {
        break;
      }

      try {
        await task();
        if (!isCurrentProcessor()) {
          break;
        }
        // Rate limiting: wait between processing messages
        await new Promise((r) => setTimeout(r, 500));
      } catch (e) {
        if (!isCurrentProcessor()) {
          break;
        }
        // Pause on any failure, not only a rate limit: retrying at once against
        // a failing endpoint (ntfy 503, a broken provider) spins a tight loop.
        logger.error('[auto-sort-daemon] Queue task failed:', e);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  } finally {
    if (tokens.get(accountId) === processorToken) {
      tokens.delete(accountId);
      globalThis.__autoSortDaemonProcessing?.set(accountId, false);
      // An event can slip into the queue between the last shift and the release
      // of the processor above; only a live queue still belongs to this account.
      restart = queue.length > 0 && globalThis.__autoSortDaemonQueues?.get(accountId) === queue;
    }
  }

  if (restart) {
    void processQueue(accountId);
  }
}

/**
 * Moves backlog back into the queue once it has drained.
 *
 * The in-memory deferred buffer is replayed first and the next batch from the
 * disk spill slot after it, so arrival order is kept and memory stays bounded.
 * Each call takes at most one queue worth of events.
 *
 * Args:
 *   accountId: Account whose backlog is replayed.
 *   queue: Queue the tasks are pushed into.
 *   isCurrentProcessor: Whether the queue still belongs to the calling processor.
 *
 * Returns:
 *   The task to run next, or undefined when no backlog is left.
 */
async function takeDeferredTask(
  accountId: string,
  queue: Array<() => Promise<void>>,
  isCurrentProcessor: () => boolean
): Promise<(() => Promise<void>) | undefined> {
  const handle = messageHandlerStore().get(accountId);
  if (!handle || !isCurrentProcessor()) {
    return undefined;
  }

  const deferred = deferredEventsStore().get(accountId);
  if (deferred?.length) {
    for (const event of deferred.splice(0, MAX_QUEUED_TASKS_PER_ACCOUNT)) {
      queue.push(() => handle(event));
    }
    return queue.shift();
  }

  const spilled = await readSpilledEvents(accountId);
  // A pause or account removal may have replaced the queue while the disk read
  // was in flight; the old processor must not refill it or keep running.
  if (!isCurrentProcessor() || messageHandlerStore().get(accountId) !== handle) {
    return undefined;
  }

  const generation = accountGenerations().get(accountId);
  for (const event of spilled) {
    queue.push(async () => {
      const isCurrent = () =>
        isCurrentProcessor() &&
        accountGenerations().get(accountId) === generation &&
        messageHandlerStore().get(accountId) === handle;
      try {
        await handle(event, { spilled: true });
      } catch (error) {
        if (!isCurrent()) {
          return;
        }
        const attempts = countSpilledAttempt(accountId, event.messageId);

        // A credential that needs a new authorization, and a message that keeps
        // failing for any other reason, would otherwise come back every few
        // seconds for as long as the slot holds them.
        if (
          !(error instanceof OAuthReauthorizationRequiredError) &&
          attempts < MAX_SPILLED_EVENT_ATTEMPTS
        ) {
          throw error;
        }

        logger.warn('[auto-sort-daemon] Giving up on a spilled event:', {
          accountId,
          messageId: event.messageId,
          attempts,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      if (!isCurrent()) {
        return;
      }
      // Only a handled event leaves the slot: a temporary failure keeps it for
      // the next drain.
      await removeSpilledEvent(accountId, event.messageId).catch((error) =>
        logger.error('[auto-sort-daemon] Failed to drop a handled spilled event:', error)
      );
      forgetSpilledAttempts(accountId, event.messageId);
    });
  }
  return queue.shift();
}

function enqueueTask(accountId: string, task: () => Promise<void>): boolean {
  if (!globalThis.__autoSortDaemonQueues) {
    globalThis.__autoSortDaemonQueues = new Map();
  }

  let queue = globalThis.__autoSortDaemonQueues.get(accountId);
  if (!queue) {
    queue = [];
    globalThis.__autoSortDaemonQueues.set(accountId, queue);
  }

  if (queue.length >= MAX_QUEUED_TASKS_PER_ACCOUNT) {
    logger.warn('[auto-sort-daemon] Event queue is full, deferring the message:', {
      accountId,
      queued: queue.length,
    });
    return false;
  }

  queue.push(task);

  // Start processing if not already processing
  void processQueue(accountId);
  return true;
}

/**
 * Keeps an event that did not fit into the queue for a later replay.
 *
 * Args:
 *   accountId: Account the event belongs to.
 *   event: Message and the folder it was seen in.
 *
 * Returns:
 *   False when the deferred buffer is full and the event has to be spilled.
 */
function deferEvent(accountId: string, event: IncomingMessageEvent): boolean {
  const deferred = deferredEventsStore().get(accountId) ?? [];

  if (deferred.length >= MAX_DEFERRED_EVENTS_PER_ACCOUNT) {
    logger.warn('[auto-sort-daemon] Deferred events are full, spilling the message:', {
      accountId,
      messageId: event.messageId,
      deferred: deferred.length,
    });
    return false;
  }

  deferred.push(event);
  deferredEventsStore().set(accountId, deferred);
  return true;
}

/**
 * Hands a new-message event to the queue without letting it overtake an older
 * one.
 *
 * While a backlog is pending, an arriving event joins the tail of the backlog
 * instead of taking a free slot ahead of messages that arrived earlier.
 *
 * Args:
 *   accountId: Account the event belongs to.
 *   event: Message and the folder it was seen in.
 */
async function dispatchEvent(accountId: string, event: IncomingMessageEvent): Promise<void> {
  const handle = messageHandlerStore().get(accountId);
  if (!handle) {
    return;
  }

  const hasBacklog =
    (deferredEventsStore().get(accountId)?.length ?? 0) > 0 || spilledBacklogStore().has(accountId);
  if (!hasBacklog && enqueueTask(accountId, () => handle(event))) {
    return;
  }

  // Behind a backlog the event joins its tail; once memory is full it goes to
  // the disk spill slot, which is replayed in turn.
  if (spilledBacklogStore().has(accountId) || !deferEvent(accountId, event)) {
    await spillEvent(accountId, event);
  }
  void processQueue(accountId);
}

async function startWatchingAccount(accountId: string): Promise<void> {
  if (!globalThis.__autoSortDaemonUnsubscribes) {
    globalThis.__autoSortDaemonUnsubscribes = new Map();
  }

  if (isAutoSortAccountPaused(accountId) || globalThis.__autoSortDaemonUnsubscribes.has(accountId)) {
    return;
  }

  const accountGeneration = {};
  accountGenerations().set(accountId, accountGeneration);
  const isCurrentGeneration = () => accountGenerations().get(accountId) === accountGeneration;

  // Only send push notifications for messages received after daemon startup.
  // On restart, syncMessages catches up on all changes since last state —
  // these are old messages that shouldn't trigger push.
  const daemonStartedAt = Date.now();

  const provider = getMailProviderForAccount(accountId);

  if (!(await ensureLegacyAutoSortSieveCleanup(accountId, provider))) {
    logger.warn(
      '[auto-sort-daemon] Waiting for legacy auto-sort Sieve cleanup before watching account:',
      accountId
    );
    return;
  }
  if (!isCurrentGeneration()) {
    return;
  }

  await loadFolderCache(accountId, provider);
  if (!isCurrentGeneration()) {
    return;
  }

  let accountEmail = accountId;
  try {
    const account = await provider.getAccount(accountId);
    if (account?.email) accountEmail = account.email;
  } catch (e) {
    logger.error('[auto-sort-daemon] Failed to load account email for:', accountId, e);
  }
  if (!isCurrentGeneration()) {
    return;
  }
  logger.debug('[auto-sort-daemon] Push target accountId:', accountId, 'email:', accountEmail);

  const handleNewMessage: NewMessageHandler = async (event, options) => {
    const { messageId, folderId } = event;
    let pushFailed = false;

    try {
      // Small delay to let Stalwart finish indexing the message.
      await new Promise((r) => setTimeout(r, 250));
      const message = await provider.getMessage(accountId, messageId);
      if (!isCurrentGeneration()) {
        // A response that lands after the watcher stopped must not sort or push.
        return;
      }
      if (!message) {
        return;
      }
      if (!event.sorted) {
        if (message.folderIds?.length) {
          // Without the roles the check below cannot tell a draft from a mailbox,
          // so a failed fetch must not be treated as "safe to sort".
          await ensureFolderRoles(accountId, provider);
        }

        if (!sitsInSystemFolder(accountId, message.folderIds)) {
          await processNewMessage(message, accountId, folderId, provider);
          if (options?.spilled) {
            // Remember the sorting, so a failed push below is retried on its own.
            await markSpilledEventSorted(accountId, messageId);
          }
        }
      }

      // Skip push for messages received before daemon startup (catch-up after
      // restart), unless the event came back from the spill slot: that message
      // arrived before the restart without getting its push.
      const messageTs = new Date(message.date).getTime();
      if (messageTs < daemonStartedAt && !options?.spilled) {
        return;
      }

      const pushKey = `${accountId}:${message.id}`;
      const reserved = await reservePushOnce(pushKey);
      if (reserved) {
        try {
          logger.debug('[auto-sort-daemon] Sending push to:', accountEmail, 'subject:', message.subject);
          const delivered = await sendPushNotification({
            accountId,
            messageId: message.id,
            subject: message.subject,
            fromName: message.from.name || message.from.email,
          });
          if (delivered === false) {
            logger.debug('[auto-sort-daemon] Push is not configured; leaving the message unmarked:', message.id);
            await releasePushLock(pushKey);
          } else {
            await markPushSent(pushKey);
            logger.debug('[auto-sort-daemon] Push sent OK:', message.id);
          }
        } catch (pushError) {
          logger.error('[auto-sort-daemon] Push send FAILED:', pushError);
          await releasePushLock(pushKey);
          pushFailed = true;
          throw pushError;
        }
      }
    } catch (e) {
      if (!isCurrentGeneration()) {
        logger.debug('[auto-sort-daemon] Ignoring a failure from a previous watcher generation:', {
          accountId,
          messageId,
        });
        return;
      }
      if (e instanceof OAuthReauthorizationRequiredError) {
        await pauseAccountForReauthorization(accountId);
      }
      logger.error('[auto-sort-daemon] Failed to process new message:', {
        accountId,
        messageId,
        folderId,
        error: e instanceof Error ? e.message : String(e),
      });

      // A spilled event is dropped from disk only after the whole handler
      // succeeded, so any failure is passed on and retried later; an in-memory
      // event is given up on after a push or rate-limit failure.
      if (pushFailed || isRateLimitError(e) || options?.spilled) {
        throw e; // Re-throw to let queue processor handle it
      }
    }
  };

  messageHandlerStore().set(accountId, handleNewMessage);

  // A previous process may have left spilled events behind; drain them now
  // instead of waiting for the next new message.
  void processQueue(accountId);

  const unsubscribe = provider.subscribeToUpdates(accountId, async (event) => {
    if (!isCurrentGeneration()) {
      return;
    }
    if (event.type === 'oauth.reauthorization_required') {
      await pauseAccountForReauthorization(accountId);
      return;
    }
    if (event.type !== 'message.new') {
      return;
    }


    const messageId = event.data?.messageId || event.data?.id;
    const folderId = event.data?.folderId || event.data?.mailboxId || 'inbox';

    if (!messageId) {
      return;
    }

    const folders = folderCacheStore().get(accountId);
    const role = folders?.rolesById.get(folderId);
    if (role && EXCLUDED_FOLDER_ROLES.has(role)) {
      return;
    }

    const name = folders?.namesById.get(folderId);
    if (isDeletedFolderName(name)) {
      return;
    }

    // Add to queue instead of processing immediately to avoid rate limiting.
    // An event that does not fit is replayed once the queue drains, in order.
    // A failure here must not surface as an unhandled rejection.
    dispatchEvent(accountId, { messageId, folderId }).catch((error) => {
      logger.error('[auto-sort-daemon] Failed to dispatch a new message event:', error);
    });
  });

  if (isAutoSortAccountPaused(accountId) || !isCurrentGeneration()) {
    unsubscribe();
    return;
  }

  globalThis.__autoSortDaemonUnsubscribes.set(accountId, unsubscribe);
  logger.debug('[auto-sort-daemon] Watching account for new messages:', accountId);
}

/**
 * Drops the spilled events kept for an account.
 *
 * Without its watcher nothing drains the slot any more, so the events would
 * outlive the account and be delivered as new notifications if it is ever
 * authorized again.
 *
 * Args:
 *   accountId: Account whose spill slot is cleared.
 */
async function clearSpilledEvents(accountId: string): Promise<void> {
  const key = spilledEventsKey(accountId);

  await withStorageLock(key, async () => {
    await writeStorage(key, []);
  }).catch((error: unknown) =>
    logger.error('[auto-sort-daemon] Failed to clear the spilled events of a removed account:', error)
  );
  spilledBacklogStore().delete(accountId);
}

/**
 * Stops watching an account and forgets everything kept for it.
 *
 * An account whose token left the store can no longer be authorized, so its
 * subscription, queue, retry counters and cached state are only work spent on a
 * mailbox no request can reach.
 *
 * Args:
 *   accountId: Account that is no longer configured.
 *   options: Keep the pause marker when the account is paused, not removed.
 */
async function stopWatchingAccount(
  accountId: string,
  options: { keepPause?: boolean } = {}
): Promise<void> {
  globalThis.__autoSortDaemonUnsubscribes?.get(accountId)?.();
  globalThis.__autoSortDaemonUnsubscribes?.delete(accountId);
  messageHandlerStore().delete(accountId);
  folderCacheStore().delete(accountId);
  deferredEventsStore().delete(accountId);

  accountGenerations().delete(accountId);
  queueTokens().delete(accountId);
  const queue = globalThis.__autoSortDaemonQueues?.get(accountId);
  if (queue) {
    queue.length = 0;
  }
  globalThis.__autoSortDaemonQueues?.delete(accountId);
  globalThis.__autoSortDaemonProcessing?.delete(accountId);

  const attempts = spilledAttemptsStore();
  const prefix = `${accountId}:`;
  for (const key of [...attempts.keys()]) {
    if (key.startsWith(prefix)) {
      attempts.delete(key);
    }
  }

  if (!options.keepPause) {
    resumeAutoSortAccount(accountId);
  }

  await clearSpilledEvents(accountId);
}

/**
 * Pauses an account whose OAuth grant was rejected and drops its active work.
 *
 * Args:
 *   accountId: Account that needs a new authorization.
 */
async function pauseAccountForReauthorization(accountId: string): Promise<void> {
  if (!isAutoSortAccountPaused(accountId)) {
    pauseAutoSortAccount(accountId);
    logger.warn('[auto-sort-daemon] Pausing account until OAuth reauthorization:', accountId);
  }

  // A periodic scan can set the marker before the subscription sees the same
  // rejected grant; the open subscription and cached work still have to go.
  await stopWatchingAccount(accountId, { keepPause: true });
}

async function startAutoSortDaemon(): Promise<void> {
  if (globalThis.__autoSortDaemonStarted) {
    return;
  }
  globalThis.__autoSortDaemonStarted = true;

  logger.debug('[auto-sort-daemon] Starting auto-sort daemon...');

  try {
    const returned = await resetStuckProcessingJobs();
    if (returned > 0) {
      logger.warn(`[auto-sort-daemon] Returned ${returned} abandoned filter job(s) to the queue`);
    }
  } catch (error) {
    logger.error('[auto-sort-daemon] Failed to reset abandoned filter jobs:', error);
  }

  // Each periodic task is guarded: a run that outlives its interval must not be
  // started again on top of itself.
  let refreshRunning = false;
  const refreshAccounts = async () => {
    if (refreshRunning) {
      logger.debug('[auto-sort-daemon] Skipping account refresh: previous run is still in progress');
      return;
    }
    refreshRunning = true;

    try {
      const accountIds = new Set<string>();

      // Invalidate cache first — tokens may have been saved by a different
      // Next.js worker or process since our last check.
      try {
        const tokenStore = new OAuthTokenStore();
        tokenStore.invalidateCache();
        const tokens = await tokenStore.loadTokens();
        for (const accountId of tokens.keys()) {
          accountIds.add(accountId);
        }

        for (const [accountId, pausedAt] of listPausedAutoSortAccounts()) {
          const token = tokens.get(accountId);
          if (!token) {
            resumeAutoSortAccount(accountId);
            await stopWatchingAccount(accountId);
            continue;
          }
          if (typeof token.issuedAt === 'number' && token.issuedAt > pausedAt) {
            resumeAutoSortAccount(accountId);
            logger.info('[auto-sort-daemon] Resuming account after new OAuth sign-in:', accountId);
          }
        }
      } catch (e) {
        // A store that cannot be read says nothing about which accounts exist,
        // so the watchers are left as they are rather than torn down by it.
        logger.error('[auto-sort-daemon] Failed to load OAuth tokens:', e);
        return;
      }

      if (accountIds.size === 0) {
        logger.debug('[auto-sort-daemon] No accounts found to watch');
      }

      // Accounts are reconciled before the new ones start, so an account that
      // lost its token stops being watched even when no account is left at all.
      for (const accountId of [...(globalThis.__autoSortDaemonUnsubscribes?.keys() ?? [])]) {
        if (!accountIds.has(accountId)) {
          await stopWatchingAccount(accountId);
          logger.debug('[auto-sort-daemon] Stopped watching an account without a token:', accountId);
        }
      }

      for (const accountId of accountIds) {
        if (isAutoSortAccountPaused(accountId)) {
          continue;
        }
        try {
          await startWatchingAccount(accountId);
        } catch (e) {
          logger.error('[auto-sort-daemon] Failed to start watcher for account:', accountId, e);
        }
      }

      await refreshFolderCaches();
    } catch (e) {
      logger.error('[auto-sort-daemon] Failed to refresh accounts:', e);
    } finally {
      refreshRunning = false;
    }
  };

  // Start immediately + refresh periodically (new accounts could be added).
  await refreshAccounts();
  setInterval(refreshAccounts, 60_000);

  // Process pending filter jobs every 10 seconds
  let jobsRunning = false;
  const processJobs = async () => {
    if (jobsRunning) {
      logger.debug('[auto-sort-daemon] Skipping job polling: previous run is still in progress');
      return;
    }
    jobsRunning = true;

    try {
      await processJobQueue();
    } catch (error) {
      logger.error('[auto-sort-daemon] Error in job processing:', error);
    } finally {
      jobsRunning = false;
    }
  };

  // Start job processing immediately and then periodically
  void processJobs();
  setInterval(processJobs, 10_000);

  // Periodic full-scan fallback: every 10 minutes run rules over all folders
  // for all accounts. This catches messages that slipped through the real-time
  // subscription (e.g. messages delivered during a polling gap or timeout).
  let fullScanRunning = false;
  const runFullScan = async () => {
    if (fullScanRunning) {
      logger.debug('[auto-sort-daemon] Skipping full scan: previous run is still in progress');
      return;
    }
    fullScanRunning = true;

    try {
      const { processAutoSortRules } = await import('@/scripts/process-auto-sort-rules');
      await processAutoSortRules();
    } catch (error) {
      logger.error('[auto-sort-daemon] Error in periodic full-scan:', error);
    } finally {
      fullScanRunning = false;
    }
  };

  // First full-scan after 2 minutes (give the server time to settle on startup),
  // then every 10 minutes.
  setTimeout(() => {
    void runFullScan();
    setInterval(runFullScan, 10 * 60 * 1000);
  }, 2 * 60 * 1000);

  // Cleanup old completed/failed jobs once per day
  setInterval(() => {
    cleanupOldJobs().catch((error) => {
      logger.error('[auto-sort-daemon] Error cleaning up old jobs:', error);
    });
  }, 24 * 60 * 60 * 1000);
}

export { startAutoSortDaemon };
