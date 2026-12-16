/**
 * HTTP request count of a folder listing of a system role.
 *
 * Stalwart reports opaque mailbox ids, so listing a system folder role needs
 * the mailbox the role names. The folder list already carries that mapping, so
 * a listing that follows it costs one JMAP request. Writes never rely on a
 * remembered mapping: a reassigned role has to send messages to the mailbox the
 * role names now.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

interface StubState {
  mailboxes: Array<{ id: string; name: string; role?: string }>;
}

const SESSION = {
  apiUrl: 'http://stalwart:8080/jmap',
  primaryAccounts: { mail: 'account-1' },
  accounts: { 'account-1': {} },
  capabilities: { 'urn:ietf:params:jmap:core': { maxObjectsInGet: 200 } },
};

/**
 * Stubs the one JMAP endpoint the client calls and records every request body.
 *
 * Args:
 *   state: Live server state the stub answers from; tests may mutate it to
 *     simulate a role reassignment.
 *
 * Returns:
 *   The fetch mock, whose calls carry the request bodies.
 */
function stubJmapEndpoint(state: StubState) {
  const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      methodCalls: Array<[string, Record<string, any>, string]>;
    };
    const methodResponses = body.methodCalls.map(([method, , callId]) => {
      if (method === 'Mailbox/get') {
        return ['Mailbox/get', { state: 'mailbox-state', list: state.mailboxes }, callId];
      }
      if (method === 'Email/query') {
        return ['Email/query', { ids: ['message-1'], position: 0, total: 1 }, callId];
      }
      if (method === 'Email/get') {
        return [
          'Email/get',
          {
            state: 'email-state',
            list: [
              {
                id: 'message-1',
                threadId: 'thread-1',
                from: [{ email: 'alice@example.test' }],
                to: [],
                subject: 'Hello',
                receivedAt: '2026-11-20T10:00:00Z',
                keywords: {},
                hasAttachment: false,
                mailboxIds: { 'mailbox-other': true },
              },
            ],
          },
          callId,
        ];
      }
      if (method === 'Email/set') {
        return ['Email/set', { updated: {} }, callId];
      }
      return ['error', { type: 'unknownMethod' }, callId];
    });
    return new Response(JSON.stringify({ methodResponses }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/**
 * Builds a provider backed by a real JMAP client over the stubbed endpoint.
 *
 * Returns:
 *   The provider.
 */
function providerOverStubbedClient() {
  const provider = new StalwartJMAPProvider();
  const client = new JMAPClient('http://stalwart:8080', 'token', 'account-1');
  vi.spyOn(client, 'getSession').mockResolvedValue(SESSION as never);
  (client as unknown as { resolveUrlToIp: (url: string) => Promise<string> }).resolveUrlToIp = (
    url: string
  ) => Promise.resolve(url);
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  return provider;
}

/**
 * Reads the JMAP request body sent by one fetch call.
 *
 * Args:
 *   fetchMock: Stub standing in for fetch.
 *   call: Index of the fetch call.
 *
 * Returns:
 *   The parsed request body.
 */
function requestBody(fetchMock: ReturnType<typeof vi.fn>, call: number) {
  return JSON.parse(String((fetchMock.mock.calls[call]?.[1] as RequestInit).body));
}

/** Server state with the three system mailboxes the tests list. */
function defaultState(): StubState {
  return {
    mailboxes: [
      { id: 'mailbox-inbox', name: 'Inbox', role: 'inbox' },
      { id: 'mailbox-sent', name: 'Sent', role: 'sent' },
      { id: 'mailbox-junk', name: 'Junk', role: 'junk' },
    ],
  };
}

describe('folder role listing requests', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('lists a system folder role in one request once the folder list is loaded', async () => {
    const fetchMock = stubJmapEndpoint(defaultState());
    const provider = providerOverStubbedClient();

    await provider.getFolders('account-1');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const page = await provider.getMessages('account-1', 'inbox', { limit: 10 });

    expect(page.messages.map((message) => message.id)).toEqual(['message-1']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const listing = requestBody(fetchMock, 1);
    expect(listing.methodCalls.map((call: [string]) => call[0])).toEqual([
      'Email/query',
      'Email/get',
    ]);
    expect(listing.methodCalls[0][1].filter).toEqual({ inMailbox: 'mailbox-inbox' });
    expect(listing.methodCalls[1][1]['#ids']).toEqual({
      resultOf: '0',
      name: 'Email/query',
      path: '/ids',
    });

    await provider.getMessages('account-1', 'inbox', { limit: 10 });

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('remembers the spam role from the folder list', async () => {
    const fetchMock = stubJmapEndpoint(defaultState());
    const provider = providerOverStubbedClient();

    await provider.getFolders('account-1');
    await provider.getMessages('account-1', 'spam', { limit: 10 });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestBody(fetchMock, 1).methodCalls[0][1].filter).toEqual({
      inMailbox: 'mailbox-junk',
    });
  });

  it('resolves a role with a separate lookup when the folder list was not loaded yet', async () => {
    const fetchMock = stubJmapEndpoint(defaultState());
    const provider = providerOverStubbedClient();

    const first = await provider.getMessages('account-1', 'inbox', { limit: 10 });

    expect(first.messages.map((message) => message.id)).toEqual(['message-1']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestBody(fetchMock, 0).methodCalls[0][0]).toBe('Mailbox/get');
    const listing = requestBody(fetchMock, 1);
    expect(listing.methodCalls.map((call: [string]) => call[0])).toEqual([
      'Email/query',
      'Email/get',
    ]);
    expect(listing.methodCalls[0][1].filter).toEqual({ inMailbox: 'mailbox-inbox' });

    await provider.getMessages('account-1', 'inbox', { limit: 10 });

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('resolves the destination role fresh before moving messages', async () => {
    const state = defaultState();
    const fetchMock = stubJmapEndpoint(state);
    const provider = providerOverStubbedClient();

    await provider.getFolders('account-1');

    // The server moves the inbox role to another mailbox after the folder list.
    state.mailboxes = [{ id: 'mailbox-inbox-new', name: 'Inbox', role: 'inbox' }];

    await provider.bulkUpdateMessages('account-1', {
      ids: ['message-1'],
      action: 'move',
      payload: { folderId: 'inbox' },
    });

    const setBody = requestBody(fetchMock, fetchMock.mock.calls.length - 1);
    const setCall = setBody.methodCalls.find((call: [string]) => call[0] === 'Email/set');
    expect(setCall[1].update['message-1']).toMatchObject({
      'mailboxIds/mailbox-inbox-new': true,
    });
    expect(setCall[1].update['message-1']).not.toHaveProperty('mailboxIds/mailbox-inbox');
  });
});
