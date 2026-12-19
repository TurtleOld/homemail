/**
 * Request boundaries of the bulk action route.
 *
 * The bucket a bulk action counts against has to be the account and the real
 * client address, not a header the caller writes, and one request may only act
 * on as many messages as the server can handle in a batch.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  bulkUpdateMessages: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { POST } from '@/app/api/mail/messages/bulk/route';

function bulkRequest(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new NextRequest('https://app.example.test/api/mail/messages/bulk', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('bulk message route boundaries', () => {
  const originalTrustProxy = process.env.TRUST_PROXY;

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.bulkUpdateMessages.mockResolvedValue(undefined);
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 9, resetAt: 0 });
    mocks.getMailProviderForAccount.mockReturnValue({
      bulkUpdateMessages: mocks.bulkUpdateMessages,
    });
  });

  afterEach(() => {
    if (originalTrustProxy === undefined) {
      delete process.env.TRUST_PROXY;
    } else {
      process.env.TRUST_PROXY = originalTrustProxy;
    }
  });

  it('counts the action against the account and the proxied client address', async () => {
    process.env.TRUST_PROXY = 'true';

    const request = bulkRequest(
      { ids: ['msg-1'], action: 'markRead' },
      { 'x-forwarded-for': '198.51.100.4, 203.0.113.7' }
    );
    await POST(request);

    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      'account-1:203.0.113.7',
      'bulk',
      request,
      '203.0.113.7'
    );
  });

  it('does not let a client pick its own bucket through a forwarding header', async () => {
    delete process.env.TRUST_PROXY;

    await POST(
      bulkRequest({ ids: ['msg-1'], action: 'markRead' }, { 'x-forwarded-for': '203.0.113.7' })
    );

    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      'account-1:unknown',
      'bulk',
      expect.anything(),
      'unknown'
    );
  });

  it('reports a throttled action with the time the window resets', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });

    const response = await POST(bulkRequest({ ids: ['msg-1'], action: 'markRead' }));

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.bulkUpdateMessages).not.toHaveBeenCalled();
  });

  it('accepts a batch at the limit', async () => {
    const ids = Array.from({ length: 1000 }, (_, index) => `msg-${index}`);

    const response = await POST(bulkRequest({ ids, action: 'markRead' }));

    expect(response.status).toBe(200);
    expect(mocks.bulkUpdateMessages).toHaveBeenCalledOnce();
  });

  it('passes the folder a delete was started from through to the provider', async () => {
    const response = await POST(
      bulkRequest({
        ids: ['msg-1'],
        action: 'delete',
        payload: { sourceFolderId: 'inbox-1' },
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.bulkUpdateMessages).toHaveBeenCalledWith('account-1', {
      ids: ['msg-1'],
      action: 'delete',
      payload: { sourceFolderId: 'inbox-1' },
    });
  });

  it('rejects a batch above the limit', async () => {
    const ids = Array.from({ length: 1001 }, (_, index) => `msg-${index}`);

    const response = await POST(bulkRequest({ ids, action: 'markRead' }));

    expect(response.status).toBe(400);
    expect(mocks.bulkUpdateMessages).not.toHaveBeenCalled();
  });

  it('rejects an oversized request body before parsing it', async () => {
    const response = await POST(
      new NextRequest('https://app.example.test/api/mail/messages/bulk', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '999999999' },
        body: JSON.stringify({ ids: ['msg-1'], action: 'markRead' }),
      })
    );

    expect(response.status).toBe(413);
    expect(mocks.bulkUpdateMessages).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON with a client error', async () => {
    const response = await POST(
      new NextRequest('https://app.example.test/api/mail/messages/bulk', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-json',
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.bulkUpdateMessages).not.toHaveBeenCalled();
  });
});
