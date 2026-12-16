import { logger } from '../lib/logger';
import { getMailProviderForAccount } from '../lib/get-provider';
import { checkMessageMatchesRule, applyRuleActions } from '../lib/apply-auto-sort-rules';
import type { MessageListItem, Folder } from '../lib/types';
import { flushProcessedMessages, loadProcessedMessages } from '../lib/auto-sort-processed-cache';
import { loadRules } from '../lib/filter-rules-store';
import { OAuthTokenStore } from '../lib/oauth-token-store';
import { OAuthReauthorizationRequiredError } from '../lib/oauth-errors';
import { isAutoSortAccountPaused, pauseAutoSortAccount } from '../lib/auto-sort-pause';
import { ensureLegacyAutoSortSieveCleanup } from '../lib/legacy-auto-sort-sieve';

declare global {
  var __autoSortInFlightAccounts: Map<string, Promise<void>> | undefined;
}

const EXCLUDED_FOLDER_ROLES = new Set(['sent', 'trash', 'drafts']);

function inFlightAccounts(): Map<string, Promise<void>> {
  if (!globalThis.__autoSortInFlightAccounts) {
    globalThis.__autoSortInFlightAccounts = new Map();
  }
  return globalThis.__autoSortInFlightAccounts;
}

/**
 * Run auto-sort for one account unless a pass for it is already in flight.
 *
 * Manual triggers and the periodic sweep share this map, so a second trigger
 * joins the running pass instead of scanning the same mailbox twice with a
 * stale processed snapshot.
 *
 * Args:
 *   accountId: Account whose folders should be processed.
 *
 * Returns:
 *   The running pass, or a newly started one that removes itself when done.
 */
function processAccountOnce(accountId: string): Promise<void> {
  if (isAutoSortAccountPaused(accountId)) {
    logger.debug(`[auto-sort] Account ${accountId} is paused until OAuth reauthorization; skipping`);
    return Promise.resolve();
  }

  const inFlight = inFlightAccounts();
  const existing = inFlight.get(accountId);
  if (existing) {
    logger.info(`[auto-sort] Account ${accountId} is already being processed; skipping duplicate run`);
    return existing;
  }

  const run = processAccount(accountId, getMailProviderForAccount(accountId)).finally(() => {
    if (inFlight.get(accountId) === run) {
      inFlight.delete(accountId);
    }
  });
  inFlight.set(accountId, run);
  return run;
}

async function processAccount(accountId: string, provider: any): Promise<void> {
  try {
    logger.info(`[auto-sort] Processing account ${accountId}`);

    const rules = (await loadRules(accountId)).filter((r) => r.enabled);
    if (!(await ensureLegacyAutoSortSieveCleanup(accountId, provider))) {
      logger.warn(`[auto-sort] Skipping account ${accountId}: legacy Sieve cleanup is not confirmed`);
      return;
    }

    if (rules.length === 0) {
      logger.info(`[auto-sort] No enabled rules for account ${accountId}`);
      return;
    }

    // Load once at the start — all mutations happen in memory. A read failure
    // aborts this account: an empty map would treat every message as new and
    // apply the rules to mail that was already sorted.
    const processedCache = await loadProcessedMessages(accountId);
    const processedSet = new Set(Object.keys(processedCache.ids));
    // Only ids this run sorted are written back, so a reset that lands while the
    // scan is running cannot be undone by the flush below.
    const processedThisRun: Record<string, number> = {};
    const folders = await provider.getFolders(accountId);

    // Process all folders except system ones
    const foldersToCheck = folders.filter((f: Folder) => {
      if (f.role && EXCLUDED_FOLDER_ROLES.has(f.role)) return false;
      return true;
    });

    logger.info(`[auto-sort] Checking ${foldersToCheck.length} folder(s) for account ${accountId}`);

    let dirtyCount = 0;

    for (const folder of foldersToCheck) {
      logger.info(`[auto-sort] Checking folder ${folder.name} (${folder.id})`);

      try {
        // Use getMessages (compatible with both old listMessages and new provider API)
        const getMessagesFn = provider.getMessages || provider.listMessages;

        let processedCount = 0;
        let matchedCount = 0;
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        const messages: MessageListItem[] = [];

        // Collect all pages before any action mutates the folder, so moving
        // messages from a first page cannot shift the numeric cursor and skip
        // messages on the next page.
        do {
          const result = await getMessagesFn.call(provider, accountId, folder.id, {
            limit: 2000,
            sortOrder: 'desc',
            ...(cursor ? { cursor } : {}),
          });

          const pageMessages: MessageListItem[] = Array.isArray(result)
            ? result
            : result?.messages ?? [];
          messages.push(...pageMessages);
          cursor = Array.isArray(result) ? undefined : result?.nextCursor;
          if (cursor && seenCursors.has(cursor)) {
            cursor = undefined;
          } else if (cursor) {
            seenCursors.add(cursor);
          }

          logger.info(`[auto-sort] Found ${pageMessages.length} messages in folder ${folder.name}`);
        } while (cursor);

        for (const message of messages) {
          // Skip if already processed by this script
          if (processedSet.has(message.id)) {
            continue;
          }

          processedCount++;

          try {
            let applied = false;
            let deferred = false;
            // Check each rule in order; stop at first match
            for (const rule of rules) {
              try {
                const matches = await checkMessageMatchesRule(
                  message,
                  rule,
                  provider,
                  accountId,
                  folder.id
                );

                if (matches) {
                  logger.info(`[auto-sort] Message ${message.id} matches rule "${rule.name}"`);
                  const outcome = await applyRuleActions(message.id, rule, provider, accountId);
                  deferred = outcome.deferred;
                  matchedCount++;
                  applied = true;
                  break;
                }
              } catch (ruleError) {
                if (ruleError instanceof OAuthReauthorizationRequiredError) {
                  throw ruleError;
                }
                logger.error(`[auto-sort] Error processing rule ${rule.name} for message ${message.id}:`, ruleError);
              }
            }

            // A deferred age action must stay out of the cache so a later
            // sweep sees the message again once it is old enough.
            if (!deferred) {
              const now = Date.now();
              processedThisRun[message.id] = now;
              processedSet.add(message.id);
              dirtyCount++;
            }
          } catch (messageError) {
            if (messageError instanceof OAuthReauthorizationRequiredError) {
              // Let the folder handler pause and stop the sweep; the final
              // flush below still saves the messages already processed here.
              throw messageError;
            }
            logger.error(`[auto-sort] Error processing message ${message.id}:`, messageError);
          }

          // Small delay to avoid hammering the server
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        logger.info(`[auto-sort] Folder ${folder.name}: processed ${processedCount} messages, matched ${matchedCount}`);
      } catch (folderError) {
        if (folderError instanceof OAuthReauthorizationRequiredError) {
          pauseAutoSortAccount(accountId);
          logger.warn(`[auto-sort] Pausing account ${accountId} until OAuth reauthorization`);
          break;
        }
        logger.error(`[auto-sort] Error processing folder ${folder.name}:`, folderError);
      }

      // Flush processed messages to disk after each folder (not per message)
      if (dirtyCount > 0) {
        try {
          await flushProcessedMessages(accountId, processedThisRun);
        } catch (error) {
          logger.error(`[auto-sort] Error flushing processed messages:`, error);
        }
        dirtyCount = 0;
      }

      // Small delay between folders
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    // Final flush in case there are remaining dirty entries
    if (dirtyCount > 0) {
      try {
        await flushProcessedMessages(accountId, processedThisRun);
      } catch (error) {
        logger.error(`[auto-sort] Error flushing processed messages:`, error);
      }
    }
  } catch (error) {
    if (error instanceof OAuthReauthorizationRequiredError) {
      pauseAutoSortAccount(accountId);
      logger.warn(`[auto-sort] Pausing account ${accountId} until OAuth reauthorization`);
      return;
    }
    logger.error(`[auto-sort] Error processing account ${accountId}:`, error);
  }
}

/**
 * Run enabled auto-sort rules over the folders of one account or of every
 * account that holds an OAuth token.
 *
 * Args:
 *   onlyAccountId: Account to process; omit to sweep all authorized accounts.
 */
export async function processAutoSortRules(onlyAccountId?: string): Promise<void> {
  logger.info('[auto-sort] Starting auto-sort rules processing');

  try {
    if (onlyAccountId) {
      logger.info(`[auto-sort] Processing account ${onlyAccountId}`);
      await processAccountOnce(onlyAccountId);
      logger.info('[auto-sort] Auto-sort rules processing completed');
      return;
    }

    // OAuth is the only account source: a stale accounts list on disk names
    // accounts nobody has authorized any more.
    const accountIds = new Set<string>();

    try {
      const tokenStore = new OAuthTokenStore();
      tokenStore.invalidateCache();
      const tokens = await tokenStore.loadTokens();
      for (const id of tokens.keys()) {
        accountIds.add(id);
      }
    } catch (e) {
      logger.error('[auto-sort] Failed to load OAuth tokens:', e);
    }

    if (accountIds.size === 0) {
      logger.info('[auto-sort] No accounts found');
      return;
    }

    logger.info(`[auto-sort] Found ${accountIds.size} account(s)`);

    for (const accountId of accountIds) {
      await processAccountOnce(accountId);
    }

    logger.info('[auto-sort] Auto-sort rules processing completed');
  } catch (error) {
    logger.error('[auto-sort] Error in auto-sort processing:', error);
  }
}

// Run if executed directly
if (require.main === module) {
  processAutoSortRules()
    .then(() => {
      logger.info('[auto-sort] Script completed successfully');
      process.exit(0);
    })
    .catch((error) => {
      logger.error('[auto-sort] Script failed:', error);
      process.exit(1);
    });
}
