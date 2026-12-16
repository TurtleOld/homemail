import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  readStorage: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/storage', () => ({ readStorage: mocks.readStorage, writeStorage: vi.fn() }));

import { GET as listMessages } from '@/app/api/mail/messages/route';
import { GET as listFolders } from '@/app/api/mail/folders/route';
import {
  GET as getSieveScripts,
  POST as saveSieveScript,
  DELETE as deleteSieveScript,
} from '@/app/api/mail/sieve/route';
import { GET as getSelection } from '@/app/api/mail/messages/selection/route';

describe('API error responses do not expose internal details', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  const originalBaseUrl = process.env.STALWART_BASE_URL;

  beforeEach(() => {
    vi.resetAllMocks();
    consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.STALWART_BASE_URL = 'http://stalwart-internal:8080';
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.readStorage.mockResolvedValue({});
    mocks.getMailProviderForAccount.mockReturnValue({
      getMessages: vi.fn(),
      getFolders: vi.fn(),
      getSieveScripts: vi.fn(),
      createOrUpdateSieveScript: vi.fn(),
      deleteSieveScript: vi.fn(),
      getMessageIds: vi.fn(),
    });
  });

  afterEach(() => {
    consoleSpy.mockRestore();
    if (originalBaseUrl === undefined) {
      delete process.env.STALWART_BASE_URL;
    } else {
      process.env.STALWART_BASE_URL = originalBaseUrl;
    }
  });

  it('hides the mail server URL and connection detail from a message listing failure', async () => {
    const provider = mocks.getMailProviderForAccount();
    provider.getMessages.mockRejectedValue(
      new Error('connect ECONNREFUSED http://stalwart-internal:8080 secret')
    );

    const response = await listMessages(
      new NextRequest('https://app.example.test/api/mail/messages?folderId=inbox-1')
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({ error: 'Mail server unavailable', code: 'CONNECTION_ERROR' });
    expect(JSON.stringify(body)).not.toContain('stalwart-internal');
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('hides the exception message from a generic message listing failure', async () => {
    const provider = mocks.getMailProviderForAccount();
    provider.getMessages.mockRejectedValue(new Error('internal stack details'));

    const response = await listMessages(
      new NextRequest('https://app.example.test/api/mail/messages?folderId=inbox-1')
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to fetch messages' });
  });

  it('hides the mail server URL from a folder listing failure', async () => {
    const provider = mocks.getMailProviderForAccount();
    provider.getFolders.mockRejectedValue(new Error('fetch failed at http://stalwart-internal:8080'));

    const response = await listFolders();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({ error: 'Mail server unavailable', code: 'CONNECTION_ERROR' });
    expect(JSON.stringify(body)).not.toContain('stalwart-internal');
  });

  it('hides exception messages from Sieve script routes', async () => {
    const provider = mocks.getMailProviderForAccount();
    provider.getSieveScripts.mockRejectedValue(new Error('sieve secret failure'));
    provider.createOrUpdateSieveScript.mockRejectedValue(new Error('sieve secret failure'));
    provider.deleteSieveScript.mockRejectedValue(new Error('sieve secret failure'));

    const listResponse = await getSieveScripts(new NextRequest('https://app.example.test/api/mail/sieve'));
    expect(listResponse.status).toBe(500);
    expect(await listResponse.json()).toEqual({ error: 'Failed to fetch Sieve scripts' });

    const saveResponse = await saveSieveScript(
      new NextRequest('https://app.example.test/api/mail/sieve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'keep;' }),
      })
    );
    expect(saveResponse.status).toBe(500);
    expect(await saveResponse.json()).toEqual({ error: 'Failed to save Sieve script' });

    const deleteResponse = await deleteSieveScript(
      new NextRequest('https://app.example.test/api/mail/sieve?id=script-1', { method: 'DELETE' })
    );
    expect(deleteResponse.status).toBe(500);
    expect(await deleteResponse.json()).toEqual({ error: 'Failed to delete Sieve script' });
  });

  it('hides exception messages from the selection route', async () => {
    const provider = mocks.getMailProviderForAccount();
    provider.getMessageIds.mockRejectedValue(new Error('selection secret failure'));

    const response = await getSelection(
      new NextRequest('https://app.example.test/api/mail/messages/selection?folderId=inbox-1')
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to collect selection' });
  });
});
