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
function createClient(apiUrl = 'http://stalwart:8080/jmap') {
  const client = new JMAPClient('http://stalwart:8080', 'user@example.test', 'secret', 'account');
  vi.spyOn(client, 'getSession').mockResolvedValue({ apiUrl } as never);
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
