import { NextRequest } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';

// ─── Connection limits ────────────────────────────────────────────────────────

/** Maximum concurrent SSE connections per accountId (within a single worker). */
const MAX_CONNECTIONS_PER_ACCOUNT = 5;

/** Maximum lifetime of a single SSE connection (30 minutes). */
const MAX_CONNECTION_AGE_MS = 30 * 60 * 1000;

/** Heartbeat interval. */
const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * In-process connection counter.  In a multi-worker Next.js deployment each
 * worker keeps its own counter, so the effective limit is
 * MAX_CONNECTIONS_PER_ACCOUNT × num-workers — acceptable as a DoS guard.
 */
const connectionCounts = new Map<string, number>();

function incrementConnections(accountId: string): boolean {
  const current = connectionCounts.get(accountId) ?? 0;
  if (current >= MAX_CONNECTIONS_PER_ACCOUNT) {
    return false;
  }
  connectionCounts.set(accountId, current + 1);
  return true;
}

function decrementConnections(accountId: string): void {
  const current = connectionCounts.get(accountId) ?? 0;
  if (current <= 1) {
    connectionCounts.delete(accountId);
  } else {
    connectionCounts.set(accountId, current - 1);
  }
}

// ─── Route handler ────────────────────────────────────────────────────────────

export async function GET(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return new Response('Unauthorized', { status: 401 });
  }

  if (!incrementConnections(session.accountId)) {
    logger.warn('[SSE] Connection limit reached', { accountId: session.accountId });
    return new Response('Too Many Connections', { status: 429 });
  }

  const provider =
    getMailProviderForAccount(session.accountId);

  let isClosed = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let unsubscribe: (() => void) | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let maxAgeTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Releases everything a connection acquired: the account slot, the timers,
   * the provider subscription and the abort listener. Idempotent, so every
   * disconnect path (cancel, abort, write failure, max age) can call it.
   */
  const cleanup = () => {
    if (isClosed) return;
    isClosed = true;
    request.signal.removeEventListener('abort', cleanup);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (maxAgeTimer) clearTimeout(maxAgeTimer);
    if (unsubscribe) {
      try { unsubscribe(); } catch { /* ignore */ }
    }
    decrementConnections(session.accountId);
    try { controller?.close(); } catch { /* ignore */ }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      const encoder = new TextEncoder();

      const sendEvent = (event: string, data: unknown) => {
        if (isClosed) return;
        try {
          const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
          streamController.enqueue(encoder.encode(message));
        } catch {
          cleanup();
        }
      };

      if (request.signal.aborted) {
        cleanup();
        return;
      }

      try {
        sendEvent('connected', { accountId: session.accountId });
        // The client is gone if even the greeting did not go through; do not
        // touch the subscription or the timers, cleanup would never free them.
        if (isClosed) return;

        unsubscribe = provider.subscribeToUpdates(session.accountId, (event) => {
          if (isClosed) return;
          if (event.type === 'oauth.reauthorization_required') {
            sendEvent(event.type, {
              ...(event.data && typeof event.data === 'object' ? event.data : {}),
              requiresOAuth: true,
            });
            cleanup();
            return;
          }
          sendEvent(event.type, event.data);
        });

        // Single shared heartbeat timer.
        heartbeatTimer = setInterval(() => {
          if (!isClosed) sendEvent('ping', { timestamp: Date.now() });
        }, HEARTBEAT_INTERVAL_MS);

        // Force-close after max age; EventSource will reconnect automatically.
        maxAgeTimer = setTimeout(() => {
          logger.info('[SSE] Max connection age reached, closing', { accountId: session.accountId });
          cleanup();
        }, MAX_CONNECTION_AGE_MS);

        request.signal.addEventListener('abort', cleanup);
      } catch (error) {
        logger.error('[SSE] Error in stream start', { error: String(error) });
        cleanup();
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
