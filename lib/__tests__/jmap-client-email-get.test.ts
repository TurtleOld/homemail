import { afterEach, describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';

/**
 * Builds a client that reaches `fetch` without resolving real DNS.
 *
 * Args:
 *   apiUrl: JMAP API endpoint the session reports.
 *
 * Returns:
 *   A client whose session and URL resolution are stubbed.
 */
function createClient(apiUrl = 'http://stalwart:8080/jmap', maxObjectsInGet?: number) {
  const client = new JMAPClient('http://stalwart:8080', 'secret', 'account');
  const session: Record<string, unknown> = { apiUrl };
  if (maxObjectsInGet !== undefined) {
    session.capabilities = { 'urn:ietf:params:jmap:core': { maxObjectsInGet } };
  }
  vi.spyOn(client, 'getSession').mockResolvedValue(session as never);
  (client as unknown as { resolveUrlToIp: (url: string) => Promise<string> }).resolveUrlToIp = (
    url: string
  ) => Promise.resolve(url);
  return client;
}

describe('JMAPClient getEmails response handling', () => {
  it('returns the emails the server listed', async () => {
    const client = createClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      methodResponses: [['Email/get', { list: [{ id: 'message-1' }] }, '0']],
    });

    await expect(client.getEmails(['message-1'])).resolves.toEqual([{ id: 'message-1' }]);
  });

  it('rejects a response without a list instead of reporting no such message', async () => {
    const client = createClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      methodResponses: [['Email/get', {}, '0']],
    });

    await expect(client.getEmails(['message-1'])).rejects.toThrow('missing list');
  });

  it('batches Email/get by the session maxObjectsInGet', async () => {
    const client = createClient('http://stalwart:8080/jmap', 2);
    const request = vi.spyOn(client, 'request').mockResolvedValue({
      methodResponses: [['Email/get', { list: [] }, '0']],
    });

    await client.getEmails(['message-1', 'message-2', 'message-3']);

    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][0][0][1].ids).toEqual(['message-1', 'message-2']);
    expect(request.mock.calls[1][0][0][1].ids).toEqual(['message-3']);
  });

  it('falls back to 200 ids per Email/get when the session does not publish a limit', async () => {
    const client = createClient();
    const request = vi.spyOn(client, 'request').mockResolvedValue({
      methodResponses: [['Email/get', { list: [] }, '0']],
    });
    const ids = Array.from({ length: 201 }, (_, index) => `message-${index + 1}`);

    await client.getEmails(ids);

    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][0][0][1].ids).toHaveLength(200);
    expect(request.mock.calls[1][0][0][1].ids).toHaveLength(1);
  });
});

describe('JMAPClient queryEmails total calculation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('serializes calculateTotal into the Email/query request', async () => {
    const client = createClient();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        methodResponses: [['Email/query', { ids: ['message-1'], position: 0, total: 7 }, '0']],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await client.queryEmails('inbox-1', { calculateTotal: true });

    expect(result.total).toBe(7);
    const requestBody = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string);
    expect(requestBody.methodCalls[0][1]).toMatchObject({
      accountId: 'account',
      calculateTotal: true,
    });
  });

  it('leaves calculateTotal out when the caller does not ask for it', async () => {
    const client = createClient();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        methodResponses: [['Email/query', { ids: [], position: 0 }, '0']],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await client.queryEmails('inbox-1', {});

    const requestBody = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string);
    expect(requestBody.methodCalls[0][1]).not.toHaveProperty('calculateTotal');
  });
});
