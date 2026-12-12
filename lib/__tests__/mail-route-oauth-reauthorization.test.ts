/**
 * How the mail API answers a grant that needs a new authorization.
 *
 * A route that runs into OAuthReauthorizationRequiredError has to tell the
 * client to authorize again: a 500 or 502 reads as a server fault and leaves the
 * user with a mailbox that never loads. Every other failure keeps the answer the
 * route already gave.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  getMessages: vi.fn(),
  getMessage: vi.fn(),
  getFolders: vi.fn(),
  bulkUpdateMessages: vi.fn(),
  getMessageSource: vi.fn(),
  readStorage: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/storage', () => ({ readStorage: mocks.readStorage, writeStorage: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { GET as listMessages } from '@/app/api/mail/messages/route';
import { GET as getMessage } from '@/app/api/mail/messages/[id]/route';
import { GET as getFolders } from '@/app/api/mail/folders/route';
import { GET as getStatistics } from '@/app/api/mail/statistics/route';
import { POST as bulkAction } from '@/app/api/mail/messages/bulk/route';
import { POST as bulkExport } from '@/app/api/mail/messages/bulk/export/route';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

const REAUTHORIZE = { error: 'OAuth authorization required', requiresOAuth: true };

/**
 * Builds a request the route handlers can read.
 *
 * Args:
 *   path: Path of the endpoint, query included.
 *   body: JSON payload for a POST request.
 *
 * Returns:
 *   The request to hand to the handler.
 */
function request(path: string, body?: Record<string, unknown>) {
  return new NextRequest(`https://app.example.test${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

/**
 * Reads a reauthorization reply back.
 *
 * Args:
 *   response: Reply of a route handler.
 *
 * Returns:
 *   The status, headers and body of the reply.
 */
async function readReply(response: Response) {
  return {
    status: response.status,
    noStore: response.headers.get('cache-control'),
    body: await response.json(),
  };
}

describe('mail routes and a grant that needs a new authorization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.readStorage.mockResolvedValue({});
    mocks.getMailProviderForAccount.mockReturnValue({
      getMessages: mocks.getMessages,
      getMessage: mocks.getMessage,
      getFolders: mocks.getFolders,
      getAccountMessageTotal: vi.fn().mockResolvedValue(0),
      bulkUpdateMessages: mocks.bulkUpdateMessages,
      getMessageSource: mocks.getMessageSource,
    });
  });

  it('answers a listing with 401 and no caching', async () => {
    mocks.getMessages.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const reply = await readReply(
      await listMessages(request('/api/mail/messages?folderId=inbox-1'))
    );

    expect(reply.status).toBe(401);
    expect(reply.body).toEqual(REAUTHORIZE);
    expect(reply.noStore).toBe('no-store');
  });

  it('keeps answering a listing failure with 500', async () => {
    mocks.getMessages.mockRejectedValue(new Error('jmap exploded'));

    const response = await listMessages(request('/api/mail/messages?folderId=inbox-1'));

    expect(response.status).toBe(500);
  });

  it('answers a message read with 401', async () => {
    mocks.getMessage.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const response = await getMessage(request('/api/mail/messages/message-1'), {
      params: Promise.resolve({ id: 'message-1' }),
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(REAUTHORIZE);
  });

  it('answers a folder listing with 401', async () => {
    mocks.getFolders.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const response = await getFolders();

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(REAUTHORIZE);
  });

  it('answers statistics with 401', async () => {
    mocks.getFolders.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const response = await getStatistics();

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(REAUTHORIZE);
  });

  it('keeps answering a statistics failure with 500', async () => {
    mocks.getFolders.mockRejectedValue(new Error('jmap exploded'));

    const response = await getStatistics();

    expect(response.status).toBe(500);
  });

  it('answers a bulk action with 401', async () => {
    mocks.bulkUpdateMessages.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const response = await bulkAction(
      request('/api/mail/messages/bulk', { ids: ['message-1'], action: 'markRead' })
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(REAUTHORIZE);
  });

  it('keeps answering a bulk action failure with 500', async () => {
    mocks.bulkUpdateMessages.mockRejectedValue(new Error('jmap exploded'));

    const response = await bulkAction(
      request('/api/mail/messages/bulk', { ids: ['message-1'], action: 'markRead' })
    );

    expect(response.status).toBe(500);
  });

  it('answers a bulk export with 401', async () => {
    mocks.getMessageSource.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const response = await bulkExport(
      request('/api/mail/messages/bulk/export', { messageIds: ['message-1'] })
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(REAUTHORIZE);
  });

  it('keeps answering a bulk export failure with 500', async () => {
    mocks.getMessageSource.mockRejectedValue(new Error('jmap exploded'));

    const response = await bulkExport(
      request('/api/mail/messages/bulk/export', { messageIds: ['message-1'] })
    );

    expect(response.status).toBe(500);
  });
});
