/**
 * Shared per-account realtime subscriptions for JMAP.
 *
 * Every browser SSE connection and the auto-sort daemon subscribe here, so one
 * server-side listener per account owns the eventSourceUrl stream, or the
 * shared fallback poller when the server does not provide one.
 */

import { logger } from '@/lib/logger';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';
import { EVENT_SOURCE_PING_SECONDS, isEventStreamContentType } from './jmap-event-source';

export interface JmapSubscriptionEvent {
  type: string;
  data: any;
}

export interface JmapSubscriptionState {
  mailboxState: string;
  emailObjectState: string;
}

export interface JmapSubscriptionSyncOutcome {
  events: JmapSubscriptionEvent[];
  state?: JmapSubscriptionState;
}

export interface JmapSubscriptionSource {
  /**
   * Opens the account's event source stream.
   *
   * Returns:
   *   The streaming response, or null when the server advertises no event
   *   source URL.
   */
  openEvents(accountId: string, signal: AbortSignal): Promise<Response | null>;
  /**
   * Runs one synchronisation cycle and returns events to fan out.
   */
  sync(accountId: string, state?: JmapSubscriptionState): Promise<JmapSubscriptionSyncOutcome>;
}

type SubscriptionCallback = (event: JmapSubscriptionEvent) => void;

interface SharedSubscription {
  accountId: string;
  source: JmapSubscriptionSource;
  subscribers: Set<SubscriptionCallback>;
  stopped: boolean;
  mode: 'starting' | 'sse' | 'poll' | 'stopped';
  connecting: boolean;
  abortController?: AbortController;
  pollTimer?: ReturnType<typeof setInterval>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  activityTimer?: ReturnType<typeof setTimeout>;
  syncRetryTimer?: ReturnType<typeof setTimeout>;
  syncInFlight?: Promise<void>;
  syncQueued: boolean;
  state?: JmapSubscriptionState;
}

export const FALLBACK_POLL_INTERVAL_MS = 15_000;
export const SSE_OPEN_TIMEOUT_MS = 10_000;
export const SSE_ACTIVITY_TIMEOUT_MS = EVENT_SOURCE_PING_SECONDS * 2 * 1000 + 5_000;
export const SSE_RETRY_INTERVAL_MS = 30_000;
export const SYNC_RETRY_INTERVAL_MS = 15_000;
export const SSE_MAX_BUFFER_CHARS = 1024 * 1024;

declare global {
  var __jmapSubscriptionEntries: Map<string, SharedSubscription> | undefined;
}

function subscriptionEntries(): Map<string, SharedSubscription> {
  if (!globalThis.__jmapSubscriptionEntries) {
    globalThis.__jmapSubscriptionEntries = new Map();
  }
  return globalThis.__jmapSubscriptionEntries;
}

function broadcast(entry: SharedSubscription, event: JmapSubscriptionEvent): void {
  if (entry.stopped) return;
  for (const subscriber of [...entry.subscribers]) {
    try {
      subscriber(event);
    } catch (error) {
      logger.error('[jmap-subscriptions] Subscriber failed to handle an event:', error);
    }
  }
}

function stopEntry(entry: SharedSubscription): void {
  entry.stopped = true;
  entry.mode = 'stopped';
  entry.abortController?.abort();
  if (entry.pollTimer) {
    clearInterval(entry.pollTimer);
    entry.pollTimer = undefined;
  }
  if (entry.reconnectTimer) {
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = undefined;
  }
  if (entry.activityTimer) {
    clearTimeout(entry.activityTimer);
    entry.activityTimer = undefined;
  }
  if (entry.syncRetryTimer) {
    clearTimeout(entry.syncRetryTimer);
    entry.syncRetryTimer = undefined;
  }
}

function finishWithReauthorization(entry: SharedSubscription): void {
  broadcast(entry, {
    type: 'oauth.reauthorization_required',
    data: { accountId: entry.accountId, requiresOAuth: true },
  });
  stopEntry(entry);
  if (subscriptionEntries().get(entry.accountId) === entry) {
    subscriptionEntries().delete(entry.accountId);
  }
}

function scheduleSyncRetry(entry: SharedSubscription): void {
  if (entry.stopped || entry.syncRetryTimer) return;
  entry.syncRetryTimer = setTimeout(() => {
    entry.syncRetryTimer = undefined;
    if (!entry.stopped) {
      void runSync(entry);
    }
  }, SYNC_RETRY_INTERVAL_MS);
}

function handleSyncFailure(entry: SharedSubscription, error: unknown): void {
  if (error instanceof OAuthReauthorizationRequiredError) {
    finishWithReauthorization(entry);
    return;
  }
  logger.error('[jmap-subscriptions] Sync cycle failed:', error);
  scheduleSyncRetry(entry);
}

function runSync(entry: SharedSubscription): Promise<void> | undefined {
  if (entry.stopped) return undefined;
  if (entry.syncInFlight) {
    entry.syncQueued = true;
    return entry.syncInFlight;
  }

  const run = async (): Promise<void> => {
    do {
      entry.syncQueued = false;
      if (entry.stopped) return;
      try {
        const outcome = await entry.source.sync(entry.accountId, entry.state);
        if (entry.stopped) return;
        if (entry.syncRetryTimer) {
          clearTimeout(entry.syncRetryTimer);
          entry.syncRetryTimer = undefined;
        }
        if (outcome.state) {
          entry.state = outcome.state;
        }
        for (const event of outcome.events) {
          broadcast(entry, event);
        }
      } catch (error) {
        handleSyncFailure(entry, error);
        return;
      }
    } while (entry.syncQueued && !entry.stopped);
  };

  const promise = run().finally(() => {
    if (entry.syncInFlight === promise) {
      entry.syncInFlight = undefined;
    }
  });
  entry.syncInFlight = promise;
  return promise;
}

function startPolling(entry: SharedSubscription): void {
  if (entry.stopped) return;
  entry.mode = 'poll';
  if (entry.pollTimer) return;
  void runSync(entry);
  entry.pollTimer = setInterval(() => {
    void runSync(entry);
  }, FALLBACK_POLL_INTERVAL_MS);
}

function stopPolling(entry: SharedSubscription): void {
  if (!entry.pollTimer) return;
  clearInterval(entry.pollTimer);
  entry.pollTimer = undefined;
}

function scheduleSseRetry(entry: SharedSubscription): void {
  if (entry.stopped || entry.reconnectTimer) return;
  entry.reconnectTimer = setTimeout(() => {
    entry.reconnectTimer = undefined;
    if (!entry.stopped && entry.mode !== 'sse' && !entry.connecting) {
      void connectEntry(entry);
    }
  }, SSE_RETRY_INTERVAL_MS);
}

function enterFallbackPolling(entry: SharedSubscription): void {
  if (entry.stopped) return;
  if (entry.activityTimer) {
    clearTimeout(entry.activityTimer);
    entry.activityTimer = undefined;
  }
  startPolling(entry);
  scheduleSseRetry(entry);
}

interface ParsedSseEvent {
  event: string;
  data: string;
}

/**
 * Normalizes SSE line endings across chunk boundaries.
 *
 * A CRLF pair split between two reads looks like two line breaks unless the
 * trailing CR is remembered, which drops the blank line separating events.
 *
 * Args:
 *   state: Pending-CR flag carried between chunks.
 *   text: Decoded text of the latest chunk.
 *
 * Returns:
 *   Text with CRLF and CR line endings converted to LF.
 */
function normalizeSseLineEndings(
  state: { pendingCR: boolean },
  text: string
): string {
  const out: string[] = [];
  for (const character of text) {
    if (state.pendingCR) {
      state.pendingCR = false;
      if (character === '\n') continue;
    }
    if (character === '\r') {
      out.push('\n');
      state.pendingCR = true;
    } else {
      out.push(character);
    }
  }
  return out.join('');
}

function parseSseBlock(block: string): ParsedSseEvent | null {
  let event = 'message';
  const data: string[] = [];

  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const separator = line.indexOf(':');
    const field = separator === -1 ? line : line.slice(0, separator);
    let value = separator === -1 ? '' : line.slice(separator + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') {
      event = value;
    } else if (field === 'data') {
      data.push(value);
    }
  }

  if (data.length === 0 && event === 'message') return null;
  return { event, data: data.join('\n') };
}

function isStateChangeEvent(parsed: ParsedSseEvent): boolean {
  if (parsed.event === 'state') return true;
  if (parsed.event !== 'message') return false;
  try {
    const payload = JSON.parse(parsed.data) as { '@type'?: string; changed?: unknown };
    return payload['@type'] === 'StateChange' || Boolean(payload.changed);
  } catch {
    return false;
  }
}

function armActivityWatchdog(
  entry: SharedSubscription,
  abortController: AbortController
): void {
  if (entry.activityTimer) {
    clearTimeout(entry.activityTimer);
  }
  entry.activityTimer = setTimeout(() => {
    entry.activityTimer = undefined;
    if (entry.stopped || entry.mode !== 'sse') return;
    logger.warn('[jmap-subscriptions] Event source became inactive; falling back to polling');
    abortController.abort(new Error('Event source stream inactive'));
    enterFallbackPolling(entry);
  }, SSE_ACTIVITY_TIMEOUT_MS);
}

function consumeEventStream(
  entry: SharedSubscription,
  response: Response,
  abortController: AbortController
): void {
  const body = response.body;
  if (!body) {
    enterFallbackPolling(entry);
    return;
  }

  void (async () => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const lineEndings = { pendingCR: false };
    let buffer = '';
    armActivityWatchdog(entry, abortController);

    /**
     * Dispatches every complete SSE block currently buffered.
     */
    const dispatchCompleteBlocks = (): void => {
      let separator = buffer.indexOf('\n\n');
      while (separator !== -1) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const parsed = parseSseBlock(block);
        if (parsed && isStateChangeEvent(parsed)) {
          void runSync(entry);
        }
        separator = buffer.indexOf('\n\n');
      }
    };

    let overflowed = false;
    try {
      while (!entry.stopped && entry.mode === 'sse') {
        const { done, value } = await reader.read();
        if (done) break;
        armActivityWatchdog(entry, abortController);
        buffer += normalizeSseLineEndings(lineEndings, decoder.decode(value, { stream: true }));
        if (buffer.length > SSE_MAX_BUFFER_CHARS) {
          overflowed = true;
          logger.warn('[jmap-subscriptions] Event source event exceeded the buffer limit; falling back to polling');
          await reader.cancel().catch(() => {});
          break;
        }
        dispatchCompleteBlocks();
      }
      if (!overflowed && !entry.stopped && entry.mode === 'sse') {
        const tail = decoder.decode();
        if (tail) {
          buffer += normalizeSseLineEndings(lineEndings, tail);
        }
        if (buffer.length > SSE_MAX_BUFFER_CHARS) {
          logger.warn('[jmap-subscriptions] Event source event exceeded the buffer limit; falling back to polling');
          await reader.cancel().catch(() => {});
        } else {
          dispatchCompleteBlocks();
        }
      }
    } catch (error) {
      if (!entry.stopped && entry.mode === 'sse') {
        logger.warn('[jmap-subscriptions] Event source stream ended with an error:', error);
      }
    } finally {
      if (entry.activityTimer) {
        clearTimeout(entry.activityTimer);
        entry.activityTimer = undefined;
      }
      try {
        reader.releaseLock();
      } catch {
        // The reader is already released when the stream was cancelled.
      }
    }

    if (!entry.stopped && entry.mode === 'sse') {
      enterFallbackPolling(entry);
    }
  })();
}

function withOpenTimeout<T>(
  promise: Promise<T>,
  onTimeout: () => void,
  onLateValue?: (value: T) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout();
      reject(new Error(`Event source open timed out after ${SSE_OPEN_TIMEOUT_MS}ms`));
    }, SSE_OPEN_TIMEOUT_MS);

    promise.then(
      (value) => {
        if (settled) {
          onLateValue?.(value);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function connectEntry(entry: SharedSubscription): Promise<void> {
  if (entry.stopped || entry.connecting) return;

  entry.connecting = true;
  const abortController = new AbortController();
  entry.abortController = abortController;
  entry.mode = 'starting';

  try {
    const response = await withOpenTimeout(
      entry.source.openEvents(entry.accountId, abortController.signal),
      () => abortController.abort(new Error('Event source connection timed out')),
      (lateResponse) => {
        void lateResponse?.body?.cancel().catch(() => {});
      }
    );

    if (entry.stopped) {
      await response?.body?.cancel().catch(() => {});
      return;
    }

    if (response === null) {
      startPolling(entry);
      return;
    }

    if (response && !response.ok) {
      await response.body?.cancel().catch(() => {});
      if (entry.stopped) return;
      startPolling(entry);
      scheduleSseRetry(entry);
      return;
    }

    if (response) {
      const contentType = response.headers?.get?.('content-type') ?? '';
      if (!isEventStreamContentType(contentType)) {
        await response.body?.cancel().catch(() => {});
        if (entry.stopped) return;
        startPolling(entry);
        scheduleSseRetry(entry);
        return;
      }
    }

    if (response && response.body) {
      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = undefined;
      }
      stopPolling(entry);
      entry.mode = 'sse';
      void runSync(entry);
      consumeEventStream(entry, response, abortController);
      return;
    }

    startPolling(entry);
    scheduleSseRetry(entry);
  } catch (error) {
    if (entry.stopped) return;
    if (error instanceof OAuthReauthorizationRequiredError) {
      finishWithReauthorization(entry);
      return;
    }
    logger.warn('[jmap-subscriptions] Event source unavailable, falling back to polling:', error);
    startPolling(entry);
    scheduleSseRetry(entry);
  } finally {
    entry.connecting = false;
  }
}

/**
 * Subscribes a listener to the shared account update stream.
 *
 * Args:
 *   accountId: Account whose updates are subscribed.
 *   source: Transport and sync operations used by the shared listener.
 *   callback: Listener receiving every update event of the account.
 *
 * Returns:
 *   Unsubscribe function; the shared listener stops when the last listener
 *   unsubscribes.
 */
export function subscribeToSharedJmapUpdates(
  accountId: string,
  source: JmapSubscriptionSource,
  callback: SubscriptionCallback
): () => void {
  const entries = subscriptionEntries();
  let entry = entries.get(accountId);

  if (!entry || entry.stopped) {
    entry = {
      accountId,
      source,
      subscribers: new Set(),
      stopped: false,
      mode: 'starting',
      connecting: false,
      syncQueued: false,
    };
    entry.subscribers.add(callback);
    entries.set(accountId, entry);
    void connectEntry(entry);
  } else {
    entry.subscribers.add(callback);
  }
  let active = true;

  return () => {
    if (!active) return;
    active = false;
    const current = entries.get(accountId);
    if (!current || current !== entry) return;
    current.subscribers.delete(callback);
    if (current.subscribers.size === 0) {
      stopEntry(current);
      entries.delete(accountId);
    }
  };
}
