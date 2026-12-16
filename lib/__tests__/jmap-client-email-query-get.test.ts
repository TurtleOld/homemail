/**
 * Listing a page of emails in one JMAP request.
 *
 * `Email/query` returns ids and `Email/get` expands them, so a page costs two
 * round trips unless the second call references the first one through a
 * resultReference (RFC 8620, section 5.5).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { JMAPClient, UnsupportedFilterError } from '@/providers/stalwart-jmap/jmap-client';

/**
 * Builds a client whose session and URL resolution never touch the network.
 *
 * Args:
 *   maxObjectsInGet: Limit the session advertises for one Email/get call.
 *
 * Returns:
 *   The stubbed client.
 */
function createClient(maxObjectsInGet = 200) {
  const client = new JMAPClient('http://stalwart:8080', 'secret', 'account');
  vi.spyOn(client, 'getSession').mockResolvedValue({
    apiUrl: 'http://stalwart:8080/jmap',
    capabilities: { 'urn:ietf:params:jmap:core': { maxObjectsInGet } },
  } as never);
  (client as unknown as { resolveUrlToIp: (url: string) => Promise<string> }).resolveUrlToIp = (
    url: string
  ) => Promise.resolve(url);
  return client;
}

/**
 * Builds a successful JMAP response for the given method responses.
 *
 * Args:
 *   methodResponses: Method responses the server reports.
 *
 * Returns:
 *   The response the fetch stub answers with.
 */
function jmapResponse(methodResponses: unknown[]) {
  return { ok: true, status: 200, json: async () => ({ methodResponses }) };
}

/**
 * Reads the JMAP request body sent by the first fetch call.
 *
 * Args:
 *   fetchMock: Stub standing in for fetch.
 *
 * Returns:
 *   The parsed request body.
 */
function requestBody(fetchMock: ReturnType<typeof vi.fn>) {
  return JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string);
}

describe('JMAPClient listEmails', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('expands the query page with a resultReference in the same request', async () => {
    const client = createClient();
    const fetchMock = vi.fn().mockResolvedValue(
      jmapResponse([
        ['Email/query', { ids: ['message-1', 'message-2'], position: 0, total: 2 }, '0'],
        ['Email/get', { list: [{ id: 'message-2' }, { id: 'message-1' }] }, '1'],
      ])
    );
    vi.stubGlobal('fetch', fetchMock);

    const page = await client.listEmails('inbox-1', {
      accountId: 'account',
      limit: 50,
      filter: { inMailbox: 'inbox-1' },
      properties: ['id', 'subject'],
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const methodCalls = requestBody(fetchMock).methodCalls;
    expect(methodCalls[0]).toEqual([
      'Email/query',
      expect.objectContaining({
        accountId: 'account',
        limit: 50,
        filter: { inMailbox: 'inbox-1' },
      }),
      '0',
    ]);
    // A result reference goes into the argument named with a leading hash, and
    // the plain argument it replaces must be absent from the serialized call.
    expect(methodCalls[1][1]).toHaveProperty('#ids', {
      resultOf: '0',
      name: 'Email/query',
      path: '/ids',
    });
    expect(methodCalls[1][1]).not.toHaveProperty('ids');
    expect(methodCalls[1]).toEqual([
      'Email/get',
      expect.objectContaining({
        accountId: 'account',
        properties: ['id', 'subject'],
      }),
      '1',
    ]);
    expect(page).toEqual({
      ids: ['message-1', 'message-2'],
      position: 0,
      total: 2,
      emails: [{ id: 'message-2' }, { id: 'message-1' }],
    });
  });

  it('caps the page at the number of ids one Email/get may carry', async () => {
    const client = createClient(2);
    const fetchMock = vi.fn().mockResolvedValue(
      jmapResponse([
        ['Email/query', { ids: ['a', 'b'], position: 0, total: 9 }, '0'],
        ['Email/get', { list: [{ id: 'a' }, { id: 'b' }] }, '1'],
      ])
    );
    vi.stubGlobal('fetch', fetchMock);

    await client.listEmails('inbox-1', { limit: 500 });

    expect(requestBody(fetchMock).methodCalls[0][1].limit).toBe(2);
  });

  it('reports an unsupported filter instead of an empty page', async () => {
    const client = createClient();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jmapResponse([
          ['error', { type: 'unsupportedFilter', description: 'not supported' }, '0'],
          ['error', { type: 'unsupportedFilter' }, '1'],
        ])
      )
    );

    await expect(client.listEmails('inbox-1', { limit: 10 })).rejects.toBeInstanceOf(
      UnsupportedFilterError
    );
  });

  it('rejects a page the server answered without a list', async () => {
    const client = createClient();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jmapResponse([
          ['Email/query', { ids: ['message-1'], position: 0 }, '0'],
          ['Email/get', {}, '1'],
        ])
      )
    );

    await expect(client.listEmails('inbox-1', { limit: 10 })).rejects.toThrow('missing list');
  });

  it('lets Email/query callers see an unsupported filter when they ask for it', async () => {
    const client = createClient();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jmapResponse([['error', { type: 'unsupportedFilter' }, '0']]))
    );

    await expect(
      client.queryEmails('inbox-1', { allowUnsupportedFilter: true })
    ).rejects.toBeInstanceOf(UnsupportedFilterError);
  });
});
