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
  getMessageSources: vi.fn(),
  getSieveScripts: vi.fn(),
  saveDraft: vi.fn(),
  updateFolder: vi.fn(),
  updateMessageFlags: vi.fn(),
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
import { GET as readMessageSource } from '@/app/api/mail/messages/[id]/source/route';
import { POST as setMessageFlags } from '@/app/api/mail/messages/[id]/flags/route';
import { PUT as updateFolderRoute } from '@/app/api/mail/folders/[id]/route';
import { GET as listSieveScripts } from '@/app/api/mail/sieve/route';
import { POST as saveDraftRoute } from '@/app/api/mail/drafts/route';
import { POST as archiveMessages } from '@/app/api/mail/archive/route';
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
 * Builds a PUT request for the route handlers that replace a resource.
 *
 * Args:
 *   path: Path of the endpoint.
 *   body: JSON payload of the request.
 *
 * Returns:
 *   The request to hand to the handler.
 */
function putRequest(path: string, body: Record<string, unknown>) {
  return new NextRequest(`https://app.example.test${path}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
    body: JSON.stringify(body),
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
      getMessageSources: mocks.getMessageSources,
      getSieveScripts: mocks.getSieveScripts,
      saveDraft: mocks.saveDraft,
      updateFolder: mocks.updateFolder,
      updateMessageFlags: mocks.updateMessageFlags,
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

    const response = await getStatistics(request('/api/mail/statistics'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(REAUTHORIZE);
  });

  it('keeps answering a statistics failure with 500', async () => {
    mocks.getFolders.mockRejectedValue(new Error('jmap exploded'));

    const response = await getStatistics(request('/api/mail/statistics'));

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
    mocks.getMessageSources.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const response = await bulkExport(
      request('/api/mail/messages/bulk/export', { messageIds: ['message-1'] })
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(REAUTHORIZE);
  });

  it('keeps answering a bulk export failure with 500', async () => {
    mocks.getMessageSources.mockRejectedValue(new Error('jmap exploded'));

    const response = await bulkExport(
      request('/api/mail/messages/bulk/export', { messageIds: ['message-1'] })
    );

    expect(response.status).toBe(500);
  });

  it('answers a message source read with 401', async () => {
    mocks.getMessageSource.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const reply = await readReply(
      await readMessageSource(request('/api/mail/messages/message-1/source'), {
        params: Promise.resolve({ id: 'message-1' }),
      })
    );

    expect(reply.status).toBe(401);
    expect(reply.body).toEqual(REAUTHORIZE);
    expect(reply.noStore).toBe('no-store');
  });

  it('keeps answering a message source failure with 502', async () => {
    mocks.getMessageSource.mockRejectedValue(new Error('jmap exploded'));

    const response = await readMessageSource(request('/api/mail/messages/message-1/source'), {
      params: Promise.resolve({ id: 'message-1' }),
    });

    expect(response.status).toBe(502);
  });

  it('answers a flag update with 401', async () => {
    mocks.updateMessageFlags.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const reply = await readReply(
      await setMessageFlags(request('/api/mail/messages/message-1/flags', { unread: true }), {
        params: Promise.resolve({ id: 'message-1' }),
      })
    );

    expect(reply.status).toBe(401);
    expect(reply.body).toEqual(REAUTHORIZE);
    expect(reply.noStore).toBe('no-store');
  });

  it('answers a folder update with 401', async () => {
    mocks.updateFolder.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const reply = await readReply(
      await updateFolderRoute(putRequest('/api/mail/folders/folder-1', { name: 'Renamed' }), {
        params: Promise.resolve({ id: 'folder-1' }),
      })
    );

    expect(reply.status).toBe(401);
    expect(reply.body).toEqual(REAUTHORIZE);
    expect(reply.noStore).toBe('no-store');
  });

  it('keeps answering a folder update failure with 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.updateFolder.mockRejectedValue(new Error('jmap exploded'));

    const response = await updateFolderRoute(putRequest('/api/mail/folders/folder-1', { name: 'Renamed' }), {
      params: Promise.resolve({ id: 'folder-1' }),
    });

    expect(response.status).toBe(500);
  });

  it('answers a sieve listing with 401', async () => {
    mocks.getSieveScripts.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const reply = await readReply(await listSieveScripts(request('/api/mail/sieve')));

    expect(reply.status).toBe(401);
    expect(reply.body).toEqual(REAUTHORIZE);
    expect(reply.noStore).toBe('no-store');
  });

  it('keeps answering a sieve listing failure with 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getSieveScripts.mockRejectedValue(new Error('jmap exploded'));

    const response = await listSieveScripts(request('/api/mail/sieve'));

    expect(response.status).toBe(500);
  });

  it('answers a draft save with 401', async () => {
    mocks.saveDraft.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const reply = await readReply(await saveDraftRoute(request('/api/mail/drafts', {})));

    expect(reply.status).toBe(401);
    expect(reply.body).toEqual(REAUTHORIZE);
    expect(reply.noStore).toBe('no-store');
  });

  it('keeps answering a draft save failure with 500', async () => {
    mocks.saveDraft.mockRejectedValue(new Error('jmap exploded'));

    const response = await saveDraftRoute(request('/api/mail/drafts', {}));

    expect(response.status).toBe(500);
  });

  it('answers an archive run with 401', async () => {
    mocks.getMessages.mockRejectedValue(new OAuthReauthorizationRequiredError());

    const reply = await readReply(
      await archiveMessages(request('/api/mail/archive', { folderId: 'inbox-1', days: 30 }))
    );

    expect(reply.status).toBe(401);
    expect(reply.body).toEqual(REAUTHORIZE);
    expect(reply.noStore).toBe('no-store');
  });

  it('keeps answering an archive failure with 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getMessages.mockRejectedValue(new Error('jmap exploded'));

    const response = await archiveMessages(
      request('/api/mail/archive', { folderId: 'inbox-1', days: 30 })
    );

    expect(response.status).toBe(500);
  });
});
