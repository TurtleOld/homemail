import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getProvider: vi.fn(),
  subscribeToUpdates: vi.fn(),
  getMessage: vi.fn(),
  processNewMessage: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getProvider,
}));
vi.mock('@/lib/process-new-message', () => ({ processNewMessage: mocks.processNewMessage }));

import { GET } from '@/app/api/mail/realtime/route';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
  mocks.getProvider.mockReturnValue({
    subscribeToUpdates: mocks.subscribeToUpdates,
    getMessage: mocks.getMessage,
  });
  mocks.subscribeToUpdates.mockReturnValue(vi.fn());
});

describe('mail realtime SSE route', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('forwards message.new without running auto-sort rules', async () => {
    const abort = new AbortController();
    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/realtime', { signal: abort.signal })
    );

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    // First chunk is the "connected" event, emitted before subscriptions start.
    await reader.read();

    const onEvent = mocks.subscribeToUpdates.mock.calls[0][1];
    await onEvent({ type: 'message.new', data: { messageId: 'message-1', folderId: 'inbox' } });

    const { value } = await reader.read();
    expect(decoder.decode(value)).toContain('event: message.new');

    // The old in-route processing waited 500ms before fetching the message.
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(mocks.processNewMessage).not.toHaveBeenCalled();
    expect(mocks.getMessage).not.toHaveBeenCalled();

    abort.abort();
  });
});

/**
 * Makes the `enqueue` of any stream controller throw on its `failIndex`-th
 * call, imitating a write to a client that vanished without a cancel.
 *
 * @param failIndex Zero-based index of the `enqueue` call that must throw.
 * @returns Counter of the `enqueue` calls the route attempted.
 */
function stubFailingEnqueue(failIndex: number) {
  const controllerPrototype = (
    globalThis as unknown as {
      ReadableStreamDefaultController: { prototype: ReadableStreamDefaultController<Uint8Array> };
    }
  ).ReadableStreamDefaultController.prototype;

  const calls = { enqueue: 0 };
  const originalEnqueue = controllerPrototype.enqueue;
  vi.spyOn(controllerPrototype, 'enqueue').mockImplementation(function (
    this: ReadableStreamDefaultController<Uint8Array>,
    chunk?: Uint8Array
  ) {
    if (calls.enqueue++ === failIndex) {
      throw new TypeError('Invalid state: Controller is already closed');
    }
    originalEnqueue.call(this, chunk);
  });

  return calls;
}

/**
 * Builds a request for the realtime endpoint.
 *
 * @param signal Abort signal driving the client disconnect, if any.
 * @returns The request to hand to the route handler.
 */
function realtimeRequest(signal?: AbortSignal): NextRequest {
  return new NextRequest('https://app.example.test/api/mail/realtime', { signal });
}

describe('mail realtime SSE connection accounting', () => {
  beforeEach(() => {
    // The connection counter is process-wide, so every test claims its own accountId.
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('releases the slot, timers and subscription when the stream is cancelled', async () => {
    mocks.getSession.mockResolvedValue({ accountId: 'cancel-account' });
    const request = realtimeRequest();
    const addListener = vi.spyOn(request.signal, 'addEventListener');
    const removeListener = vi.spyOn(request.signal, 'removeEventListener');

    const response = await GET(request);
    expect(vi.getTimerCount()).toBe(2);

    await response.body!.cancel();

    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.subscribeToUpdates.mock.results[0].value).toHaveBeenCalledTimes(1);

    const abortHandler = addListener.mock.calls.find(([type]) => type === 'abort')?.[1];
    expect(abortHandler).toBeTypeOf('function');
    expect(removeListener).toHaveBeenCalledWith('abort', abortHandler);
  });

  it('releases the slot and timers when a write to the client fails', async () => {
    mocks.getSession.mockResolvedValue({ accountId: 'write-failure-account' });
    // The first write is the "connected" event; the second one fails.
    const calls = stubFailingEnqueue(1);

    await GET(realtimeRequest());
    const onEvent = mocks.subscribeToUpdates.mock.calls[0][1];
    onEvent({ type: 'message.new', data: { messageId: 'message-1' } });

    expect(calls.enqueue).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.subscribeToUpdates.mock.results[0].value).toHaveBeenCalledTimes(1);

    // A leaked slot would leave room for four more connections, not five.
    const concurrent = await Promise.all(Array.from({ length: 5 }, () => GET(realtimeRequest())));
    expect(concurrent.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);

    await Promise.all(concurrent.map((response) => response.body!.cancel()));
  });

  it('does not subscribe or start timers when the greeting write fails', async () => {
    mocks.getSession.mockResolvedValue({ accountId: 'greeting-failure-account' });
    stubFailingEnqueue(0);

    await GET(realtimeRequest());

    expect(mocks.subscribeToUpdates).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not subscribe or start timers when the request is already aborted', async () => {
    mocks.getSession.mockResolvedValue({ accountId: 'pre-aborted-account' });
    const abort = new AbortController();
    abort.abort();

    await GET(realtimeRequest(abort.signal));

    expect(mocks.subscribeToUpdates).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the slot and timers when the request is aborted', async () => {
    mocks.getSession.mockResolvedValue({ accountId: 'abort-account' });
    const abort = new AbortController();

    await GET(realtimeRequest(abort.signal));
    expect(vi.getTimerCount()).toBe(2);

    abort.abort();

    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.subscribeToUpdates.mock.results[0].value).toHaveBeenCalledTimes(1);
  });

  it('accepts new connections after more than five disconnects', async () => {
    mocks.getSession.mockResolvedValue({ accountId: 'reconnect-account' });
    const statuses: number[] = [];

    for (let i = 0; i < 6; i++) {
      const response = await GET(realtimeRequest());
      statuses.push(response.status);
      await response.body!.cancel();
    }

    expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
  });

  it('notifies the client and closes the stream when the grant needs reauthorization', async () => {
    mocks.getSession.mockResolvedValue({ accountId: 'reauth-account' });
    const response = await GET(realtimeRequest());
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    await reader.read();

    const onEvent = mocks.subscribeToUpdates.mock.calls[0][1];
    onEvent({ type: 'oauth.reauthorization_required', data: { accountId: 'reauth-account' } });

    const notice = await reader.read();
    const chunk = decoder.decode(notice.value);
    expect(chunk).toContain('event: oauth.reauthorization_required');
    expect(chunk).toContain('requiresOAuth');
    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.subscribeToUpdates.mock.results[0].value).toHaveBeenCalledTimes(1);
  });

});
