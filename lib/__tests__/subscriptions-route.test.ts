/**
 * Regression tests for the subscription SSRF reported in #160: the server no
 * longer calls unsubscribe URLs itself, and `detect` bounds its input.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { MessageHeaderSummary } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  readStorage: vi.fn(),
  writeStorage: vi.fn(),
  getMessageHeaders: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/storage', () => ({
  readStorage: mocks.readStorage,
  writeStorage: mocks.writeStorage,
  withStorageLock: async (_keys: string | string[], fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: () => ({ getMessageHeaders: mocks.getMessageHeaders }),
}));

import { POST as unsubscribe, GET as listSubscriptions } from '@/app/api/subscriptions/route';
import { POST as detect } from '@/app/api/subscriptions/detect/route';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

const subscription = {
  id: 'sub-1',
  senderEmail: 'news@example.test',
  senderName: 'News',
  unsubscribeUrl: 'https://example.test/unsubscribe?id=1',
  lastMessageDate: new Date('2026-10-01T10:00:00Z'),
  messageCount: 3,
  isActive: true,
  createdAt: new Date('2026-09-01T10:00:00Z'),
  updatedAt: new Date('2026-10-01T10:00:00Z'),
};

function post(path: string, body: Record<string, unknown>): NextRequest {
  return new NextRequest(`https://app.example.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function message(unsubscribeHeader?: string, id = 'message-1'): MessageHeaderSummary {
  return {
    id,
    from: { email: 'news@example.test', name: 'News' },
    date: new Date('2026-10-01T10:00:00Z'),
    headers: unsubscribeHeader === undefined ? {} : { 'list-unsubscribe': unsubscribeHeader },
  };
}

describe('subscriptions route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'owner@example.test' });
    mocks.readStorage.mockResolvedValue([subscription]);
    mocks.writeStorage.mockResolvedValue(undefined);
  });

  it('does not call the unsubscribe URL from the server', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const response = await unsubscribe(post('/api/subscriptions', { subscriptionIds: ['sub-1'] }));
    const body = await response.json();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      success: true,
      unsubscribed: 1,
      unsubscribeUrls: ['https://example.test/unsubscribe?id=1'],
    });
    fetchSpy.mockRestore();
  });

  it('hands the client only https unsubscribe links', async () => {
    mocks.readStorage.mockResolvedValue([
      subscription,
      { ...subscription, id: 'sub-2', unsubscribeUrl: 'http://internal.example/unsubscribe' },
    ]);

    const response = await unsubscribe(post('/api/subscriptions', { subscriptionIds: ['sub-1', 'sub-2'] }));
    const body = await response.json();

    expect(body.unsubscribeUrls).toEqual(['https://example.test/unsubscribe?id=1']);
    // Both selected records changed status, even though only one link is usable.
    expect(body.unsubscribed).toBe(2);
  });

  it('counts only records whose status actually changed', async () => {
    mocks.readStorage.mockResolvedValue([
      subscription,
      { ...subscription, id: 'sub-2', isActive: false },
    ]);

    const response = await unsubscribe(post('/api/subscriptions', { subscriptionIds: ['sub-1', 'sub-2'] }));

    expect(await response.json()).toMatchObject({ unsubscribed: 1 });
  });

  it('returns a normalized absolute link when listing', async () => {
    mocks.readStorage.mockResolvedValue([
      { ...subscription, unsubscribeUrl: 'https://Example.TEST/Unsubscribe?id=1' },
    ]);

    const response = await listSubscriptions();
    const body = await response.json();

    expect(body[0].unsubscribeUrl).toBe('https://example.test/Unsubscribe?id=1');
  });

  it('hides a stored link that is not https when listing', async () => {
    mocks.readStorage.mockResolvedValue([
      subscription,
      { ...subscription, id: 'sub-2', unsubscribeUrl: 'http://internal.example/unsubscribe' },
    ]);

    const response = await listSubscriptions();
    const body = await response.json();

    expect(body[0].unsubscribeUrl).toBe('https://example.test/unsubscribe?id=1');
    expect(body[1].unsubscribeUrl).toBeUndefined();
  });
});

describe('subscription detect route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'owner@example.test' });
    mocks.readStorage.mockResolvedValue([]);
    mocks.writeStorage.mockResolvedValue(undefined);
    mocks.getMessageHeaders.mockResolvedValue([message('<https://example.test/unsubscribe?id=1>')]);
  });

  it('rejects an oversized messageIds batch', async () => {
    const response = await detect(post('/api/subscriptions/detect', {
      messageIds: Array.from({ length: 1000 }, (_, index) => `message-${index}`),
    }));

    expect(response.status).toBe(400);
    expect(mocks.getMessageHeaders).not.toHaveBeenCalled();
  });

  it('reads the unsubscribe headers of the whole batch in one provider call', async () => {
    mocks.getMessageHeaders.mockResolvedValue([
      message('<https://example.test/unsubscribe?id=1>', 'message-1'),
      message(undefined, 'message-2'),
    ]);

    const response = await detect(post('/api/subscriptions/detect', {
      messageIds: ['message-1', 'message-2', 'message-1'],
    }));

    expect(await response.json()).toMatchObject({ success: true, detected: 1, total: 1 });
    expect(mocks.getMessageHeaders).toHaveBeenCalledTimes(1);
    expect(mocks.getMessageHeaders).toHaveBeenCalledWith(
      'owner@example.test',
      ['message-1', 'message-2'],
      ['List-Unsubscribe', 'List-Unsubscribe-Post']
    );
  });

  it('drops unsubscribe headers that are not https', async () => {
    mocks.getMessageHeaders.mockResolvedValue([message('<http://stalwart:8080/unsubscribe?id=1>')]);

    await detect(post('/api/subscriptions/detect', { messageIds: ['message-1'] }));

    const stored = mocks.writeStorage.mock.calls[0][1] as Array<{ unsubscribeUrl?: string }>;
    expect(stored[0].unsubscribeUrl).toBeUndefined();
  });

  it('replaces a stored link that is not https with a freshly detected one', async () => {
    mocks.readStorage.mockResolvedValue([
      {
        ...subscription,
        unsubscribeUrl: 'http://stalwart:8080/unsubscribe?id=1',
        lastMessageDate: new Date('2026-10-01T10:00:00Z'),
      },
    ]);

    await detect(post('/api/subscriptions/detect', { messageIds: ['message-1'] }));

    const stored = mocks.writeStorage.mock.calls[0][1] as Array<{
      unsubscribeUrl?: string;
      lastMessageDate: Date;
    }>;
    expect(stored[0].unsubscribeUrl).toBe('https://example.test/unsubscribe?id=1');
  });

  it('stores a normalized absolute link', async () => {
    mocks.getMessageHeaders.mockResolvedValue([
      message('<https://Example.TEST/Unsubscribe?id=1>'),
    ]);

    await detect(post('/api/subscriptions/detect', { messageIds: ['message-1'] }));

    const stored = mocks.writeStorage.mock.calls[0][1] as Array<{ unsubscribeUrl?: string }>;
    expect(stored[0].unsubscribeUrl).toBe('https://example.test/Unsubscribe?id=1');
  });

  it('ignores senders whose message carries no List-Unsubscribe header', async () => {
    mocks.getMessageHeaders.mockResolvedValue([message()]);

    const response = await detect(post('/api/subscriptions/detect', { messageIds: ['message-1'] }));

    expect(await response.json()).toMatchObject({ detected: 0, total: 0 });
    expect(mocks.writeStorage.mock.calls[0][1]).toEqual([]);
  });

  it('does not recount a message that was already processed', async () => {
    const stored: Record<string, unknown> = {};
    mocks.readStorage.mockImplementation(async (key: string, fallback: unknown) =>
      key in stored ? structuredClone(stored[key]) : fallback
    );
    mocks.writeStorage.mockImplementation(async (key: string, value: unknown) => {
      stored[key] = structuredClone(value);
    });
    mocks.getMessageHeaders.mockResolvedValue([message('<https://example.test/unsubscribe?id=1>')]);

    await detect(post('/api/subscriptions/detect', { messageIds: ['message-1'] }));
    const second = await detect(post('/api/subscriptions/detect', { messageIds: ['message-1'] }));

    expect(await second.json()).toMatchObject({ detected: 0, total: 1 });
    const saved = stored['subscriptions:owner@example.test'] as Array<{ messageCount: number }>;
    expect(saved[0].messageCount).toBe(1);
  });

  it('answers with 401 requiresOAuth when the token expired', async () => {
    mocks.getMessageHeaders.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const response = await detect(post('/api/subscriptions/detect', { messageIds: ['message-1'] }));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: 'OAuth authorization required',
      requiresOAuth: true,
    });
  });
});
