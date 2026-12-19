/**
 * Shared realtime subscription behaviour per account.
 *
 * Browser tabs and the auto-sort daemon share one outbound eventSourceUrl
 * stream, or one polling loop when the server does not provide one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FALLBACK_POLL_INTERVAL_MS,
  SSE_ACTIVITY_TIMEOUT_MS,
  SSE_MAX_BUFFER_CHARS,
  SSE_OPEN_TIMEOUT_MS,
  SSE_RETRY_INTERVAL_MS,
  SYNC_RETRY_INTERVAL_MS,
  subscribeToSharedJmapUpdates,
  type JmapSubscriptionSource,
} from '@/providers/stalwart-jmap/jmap-subscription-manager';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  globalThis.__jmapSubscriptionEntries?.clear();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('shared eventSourceUrl subscriptions', () => {
  it('opens one eventSourceUrl stream for five tabs and the daemon and fans state events to all', async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const openEvents = vi.fn(async (_accountId: string, signal: AbortSignal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          signal.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {
              // Stream already closed.
            }
          });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const sync = vi.fn(async () => ({
      events: [{ type: 'message.new', data: { messageId: 'message-1' } }],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));
    const source: JmapSubscriptionSource = { openEvents, sync };
    const listeners = Array.from({ length: 6 }, () => vi.fn());

    const unsubscribes = listeners.map((listener) =>
      subscribeToSharedJmapUpdates('account-1', source, listener)
    );
    await flush();

    expect(openEvents).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
    for (const listener of listeners) {
      expect(listener).toHaveBeenCalledWith({
        type: 'message.new',
        data: { messageId: 'message-1' },
      });
    }

    listeners.forEach((listener) => listener.mockClear());
    streamController?.enqueue(
      encoder.encode(
        'event: state\ndata: {"@type":"StateChange","changed":{"a":{"Email":"e2"}}}\n\n'
      )
    );
    await flush();

    expect(openEvents).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(2);
    for (const listener of listeners) {
      expect(listener).toHaveBeenCalledTimes(1);
    }

    unsubscribes.forEach((unsubscribe) => unsubscribe());
    await flush();
  });

  it('coalesces concurrent syncs triggered by several state events', async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const openEvents = vi.fn(async (_accountId: string, signal: AbortSignal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          signal.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {
              // Stream already closed.
            }
          });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    let releaseSync: (() => void) | undefined;
    const sync = vi.fn(async () => {
      if (!releaseSync) {
        return {
          events: [],
          state: { mailboxState: 'm1', emailObjectState: 'e1' },
        };
      }
      await new Promise<void>((resolve) => {
        releaseSync = resolve;
      });
      return {
        events: [],
        state: { mailboxState: 'm2', emailObjectState: 'e2' },
      };
    });
    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-1',
      { openEvents, sync },
      vi.fn()
    );
    await flush();

    releaseSync = () => {};
    sync.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseSync = resolve;
      });
      return {
        events: [],
        state: { mailboxState: 'm1', emailObjectState: 'e1' },
      };
    });

    streamController?.enqueue(encoder.encode('event: state\ndata: {}\n\n'));
    streamController?.enqueue(encoder.encode('event: state\ndata: {}\n\n'));
    await flush();

    expect(sync).toHaveBeenCalledTimes(2);
    releaseSync?.();
    await flush();
    expect(sync).toHaveBeenCalledTimes(3);

    unsubscribe();
  });

  it('dispatches state events when CRLF and CR line endings are split across chunks', async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const openEvents = vi.fn(async (_accountId: string, signal: AbortSignal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          signal.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {
              // Stream already closed.
            }
          });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const sync = vi.fn(async () => ({
      events: [],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));

    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-crlf-split',
      { openEvents, sync },
      vi.fn()
    );
    await flush();
    expect(sync).toHaveBeenCalledTimes(1);

    streamController?.enqueue(encoder.encode('event: state\r'));
    streamController?.enqueue(encoder.encode('\ndata: {}\r'));
    streamController?.enqueue(encoder.encode('\n\r\n'));
    await flush();
    expect(sync).toHaveBeenCalledTimes(2);

    streamController?.enqueue(encoder.encode('event: state\rdata'));
    streamController?.enqueue(encoder.encode(': {}\r\r'));
    await flush();
    expect(sync).toHaveBeenCalledTimes(3);

    unsubscribe();
  });

  it('falls back to polling when the event source returns a non-stream content type', async () => {
    let cancelled = false;
    const openEvents = vi.fn(async (_accountId: string, signal: AbortSignal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {
              // Stream already closed.
            }
          });
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/html; note=text/event-stream' },
      });
    });
    const sync = vi.fn(async () => ({
      events: [],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));

    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-wrong-content-type',
      { openEvents, sync },
      vi.fn()
    );
    await flush();

    expect(cancelled).toBe(true);
    expect(sync).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('stops reading and falls back when the SSE buffer exceeds its limit', async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const openEvents = vi.fn(async (_accountId: string, _signal: AbortSignal) => {
      const chunk = encoder.encode('x'.repeat(SSE_MAX_BUFFER_CHARS + 1));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const sync = vi.fn(async () => ({
      events: [],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));

    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-large-buffer',
      { openEvents, sync },
      vi.fn()
    );
    await flush();

    expect(cancelled).toBe(true);
    expect(sync).toHaveBeenCalled();
    unsubscribe();
  });

  it('registers the subscriber before a synchronous open failure', () => {
    const openEvents = vi.fn(() => {
      throw new OAuthReauthorizationRequiredError();
    });
    const listener = vi.fn();

    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-sync-open-failure',
      { openEvents, sync: vi.fn() },
      listener
    );

    expect(listener).toHaveBeenCalledWith({
      type: 'oauth.reauthorization_required',
      data: { accountId: 'account-sync-open-failure', requiresOAuth: true },
    });
    unsubscribe();
  });
});

describe('shared polling fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('runs one poller per account when eventSourceUrl is absent', async () => {
    const openEvents = vi.fn(async () => null);
    const sync = vi.fn(async () => ({
      events: [{ type: 'mailbox.counts', data: {} }],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));
    const source: JmapSubscriptionSource = { openEvents, sync };
    const listeners = Array.from({ length: 6 }, () => vi.fn());

    const unsubscribes = listeners.map((listener) =>
      subscribeToSharedJmapUpdates('account-1', source, listener)
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(openEvents).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
    for (const listener of listeners) {
      expect(listener).toHaveBeenCalledWith({ type: 'mailbox.counts', data: {} });
    }

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sync).toHaveBeenCalledTimes(2);

    unsubscribes.forEach((unsubscribe) => unsubscribe());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('does not retry opening the event source when the session advertises none', async () => {
    const openEvents = vi.fn(async () => null);
    const sync = vi.fn(async () => ({
      events: [],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));

    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-without-event-source',
      { openEvents, sync },
      vi.fn()
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(openEvents).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SSE_RETRY_INTERVAL_MS + FALLBACK_POLL_INTERVAL_MS);
    expect(openEvents).toHaveBeenCalledTimes(1);
    expect(sync.mock.calls.length).toBeGreaterThanOrEqual(3);

    unsubscribe();
  });

  it('falls back to polling when opening the event source fails', async () => {
    const openEvents = vi.fn().mockRejectedValue(new Error('Event source failed: 405'));
    const sync = vi.fn(async () => ({
      events: [],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));
    const listener = vi.fn();

    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-1',
      { openEvents, sync },
      listener
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sync).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it('tells every subscriber to authorize again when the grant is rejected', async () => {
    const openEvents = vi.fn(async () => {
      throw new OAuthReauthorizationRequiredError();
    });
    const sync = vi.fn(async () => ({ events: [] }));
    const listeners = [vi.fn(), vi.fn()];

    const unsubscribes = listeners.map((listener) =>
      subscribeToSharedJmapUpdates('account-1', { openEvents, sync }, listener)
    );
    await vi.advanceTimersByTimeAsync(0);

    for (const listener of listeners) {
      expect(listener).toHaveBeenCalledWith({
        type: 'oauth.reauthorization_required',
        data: { accountId: 'account-1', requiresOAuth: true },
      });
    }
    expect(sync).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    unsubscribes.forEach((unsubscribe) => unsubscribe());
  });
});

describe('sync retry after transient failure', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('retries a failed sync with the previous cursor and clears the timer on success', async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const openEvents = vi.fn(async (_accountId: string, signal: AbortSignal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          signal.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {
              // Stream already closed.
            }
          });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    let attempt = 0;
    const sync = vi.fn(async (_accountId: string, state?: { mailboxState: string; emailObjectState: string }) => {
      attempt += 1;
      if (attempt === 1) {
        return {
          events: [],
          state: { mailboxState: 'mailbox-1', emailObjectState: 'email-1' },
        };
      }
      if (attempt === 2) {
        throw new Error('JMAP request failed: 503');
      }
      expect(state).toEqual({ mailboxState: 'mailbox-1', emailObjectState: 'email-1' });
      return {
        events: [],
        state: { mailboxState: 'mailbox-2', emailObjectState: 'email-2' },
      };
    });

    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-sync-retry',
      { openEvents, sync },
      vi.fn()
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(1);

    streamController?.enqueue(encoder.encode('event: state\ndata: {}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(SYNC_RETRY_INTERVAL_MS);
    expect(sync).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(SYNC_RETRY_INTERVAL_MS - 1_000);
    expect(sync).toHaveBeenCalledTimes(3);

    unsubscribe();
  });

  it('clears the scheduled retry when the last subscriber unsubscribes', async () => {
    const openEvents = vi.fn(async () => null);
    const sync = vi.fn(async () => {
      throw new Error('JMAP request failed: 503');
    });

    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-sync-retry-unsub',
      { openEvents, sync },
      vi.fn()
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(1);

    unsubscribe();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('event source timeouts and recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('times out opening the event source and falls back to shared polling', async () => {
    const openEvents = vi.fn(() => new Promise<Response | null>(() => {}));
    const sync = vi.fn(async () => ({
      events: [],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));
    const listener = vi.fn();

    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-open-timeout',
      { openEvents, sync },
      listener
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(openEvents).toHaveBeenCalledTimes(1);
    expect(sync).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(SSE_OPEN_TIMEOUT_MS);
    expect(openEvents).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(FALLBACK_POLL_INTERVAL_MS);
    expect(sync).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it('keeps a healthy stream alive across 30-second server pings', async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const openEvents = vi.fn(async (_accountId: string, signal: AbortSignal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          signal.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {
              // Stream already closed.
            }
          });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const sync = vi.fn(async () => ({
      events: [],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));
    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-ping-30s',
      { openEvents, sync },
      vi.fn()
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(openEvents).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);

    for (let ping = 0; ping < 2; ping += 1) {
      await vi.advanceTimersByTimeAsync(30_000);
      streamController?.enqueue(encoder.encode(': ping\n\n'));
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(openEvents).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('cancels a response body that arrives after the open timeout', async () => {
    let resolveOpen: ((response: Response) => void) | undefined;
    const openEvents = vi.fn(
      () =>
        new Promise<Response | null>((resolve) => {
          resolveOpen = resolve;
        })
    );
    const sync = vi.fn(async () => ({
      events: [],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));
    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-late-response',
      { openEvents, sync },
      vi.fn()
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(SSE_OPEN_TIMEOUT_MS);
    expect(sync).toHaveBeenCalledTimes(1);

    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    resolveOpen?.(
      new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(cancelled).toBe(true);
    unsubscribe();
  });

  it('falls back when the stream goes silent, then returns to one SSE connection from polling', async () => {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const encoder = new TextEncoder();
    const openEvents = vi.fn(async (_accountId: string, signal: AbortSignal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controllers.push(controller);
          signal.addEventListener('abort', () => {
            try {
              controller.close();
            } catch {
              // Stream already closed.
            }
          });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    const sync = vi.fn(async () => ({
      events: [],
      state: { mailboxState: 'm1', emailObjectState: 'e1' },
    }));
    const listener = vi.fn();

    const unsubscribe = subscribeToSharedJmapUpdates(
      'account-watchdog',
      { openEvents, sync },
      listener
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(openEvents).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SSE_ACTIVITY_TIMEOUT_MS);
    expect(sync).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(FALLBACK_POLL_INTERVAL_MS);
    expect(sync).toHaveBeenCalledTimes(3);
    expect(openEvents).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SSE_RETRY_INTERVAL_MS - FALLBACK_POLL_INTERVAL_MS);
    expect(openEvents).toHaveBeenCalledTimes(2);

    const syncAfterReconnect = sync.mock.calls.length;
    await vi.advanceTimersByTimeAsync(FALLBACK_POLL_INTERVAL_MS);
    expect(sync.mock.calls.length).toBe(syncAfterReconnect);

    controllers[1]?.enqueue(encoder.encode('event: state\ndata: {}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.mock.calls.length).toBe(syncAfterReconnect + 1);

    unsubscribe();
  });
});

describe('provider subscription multiplexing', () => {
  it('shares one eventSourceUrl connection between browser subscribers and the daemon', async () => {
    const accountId = 'shared-provider-account';
    const session = {
      apiUrl: 'https://mail.example.test/jmap',
      downloadUrl: 'https://mail.example.test/jmap/download/{accountId}/{blobId}/{name}',
      uploadUrl: 'https://mail.example.test/jmap/upload/{accountId}/',
      eventSourceUrl: 'https://mail.example.test/jmap/events/?types={types}&closeafter={closeafter}',
      primaryAccounts: { mail: accountId },
      accounts: { [accountId]: { accountCapabilities: {} } },
      capabilities: {},
    };
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const providerForBrowser = new StalwartJMAPProvider();
    const providerForDaemon = new StalwartJMAPProvider();
    const client = {
      getSession: vi.fn().mockResolvedValue(session),
      getEmails: vi.fn().mockResolvedValue([{ id: 'message-1', mailboxIds: { 'inbox': true } }]),
    };
    const syncMessages = vi.fn().mockResolvedValue({
      created: ['message-1'],
      updated: [],
      destroyed: [],
      mailboxCountsChanged: false,
      needsFullRefresh: false,
      newMailboxState: 'mailbox-1',
      newEmailObjectState: 'email-1',
    });
    for (const provider of [providerForBrowser, providerForDaemon]) {
      (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
        .fn()
        .mockResolvedValue(client);
      (provider as unknown as { syncMessages: typeof syncMessages }).syncMessages = syncMessages;
    }

    const listeners = Array.from({ length: 5 }, () => vi.fn());
    const daemonListener = vi.fn();
    const unsubscribes = [
      ...listeners.map((listener) =>
        providerForBrowser.subscribeToUpdates(accountId, listener)
      ),
      providerForDaemon.subscribeToUpdates(accountId, daemonListener),
    ];
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const eventSourceUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(eventSourceUrl).toContain('https://mail.example.test/jmap/events/');
    expect(eventSourceUrl).not.toContain('{types}');
    expect(eventSourceUrl).not.toContain('{closeafter}');
    expect(syncMessages).toHaveBeenCalledTimes(1);

    listeners.forEach((listener) => listener.mockClear());
    daemonListener.mockClear();
    streamController?.enqueue(encoder.encode('event: state\ndata: {}\n\n'));
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(syncMessages).toHaveBeenCalledTimes(2);
    for (const listener of [...listeners, daemonListener]) {
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'message.new' })
      );
    }

    unsubscribes.forEach((unsubscribe) => unsubscribe());
    await flush();
  });
});
