/**
 * DNS resolution cache of the JMAP client.
 *
 * The cache has to be keyed by hostname: keying it by the full URL keeps one
 * entry per downloaded blob for the life of the process.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const dnsMocks = vi.hoisted(() => ({ resolve4: vi.fn(), lookup: vi.fn() }));

vi.mock('node:dns', () => ({
  resolve4: dnsMocks.resolve4,
  lookup: dnsMocks.lookup,
  setServers: vi.fn(),
}));

import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';

/**
 * Resolves a URL exactly as the client does, including its cache.
 *
 * Args:
 *   client: Client whose resolution is exercised.
 *   url: URL to resolve.
 *
 * Returns:
 *   The URL with its hostname replaced by the resolved address.
 */
async function resolveUrlToIp(client: JMAPClient, url: string): Promise<string> {
  return (client as unknown as { resolveUrlToIp: (url: string) => Promise<string> }).resolveUrlToIp(
    url
  );
}

describe('JMAP client DNS cache', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });
  it('resolves a server once, however many files it serves', async () => {
    dnsMocks.resolve4.mockImplementation(
      (_hostname: string, callback: (error: Error | null, addresses: string[]) => void) =>
        callback(null, ['172.17.0.5'])
    );
    dnsMocks.lookup.mockImplementation(
      (
        _hostname: string,
        _options: unknown,
        callback: (
          error: Error | null,
          addresses: Array<{ address: string; family: number }>
        ) => void
      ) => callback(null, [{ address: '172.17.0.5', family: 4 }])
    );

    const client = new JMAPClient('http://stalwart:8080', 'token', 'account-1');

    const first = await resolveUrlToIp(
      client,
      'http://stalwart:8080/jmap/download/account-1/blob-1/a.pdf?accept=application%2Fpdf'
    );
    const second = await resolveUrlToIp(
      client,
      'http://stalwart:8080/jmap/download/account-1/blob-2/b.pdf?accept=application%2Fpdf'
    );

    expect(first).toBe(
      'http://172.17.0.5:8080/jmap/download/account-1/blob-1/a.pdf?accept=application%2Fpdf'
    );
    expect(second).toBe(
      'http://172.17.0.5:8080/jmap/download/account-1/blob-2/b.pdf?accept=application%2Fpdf'
    );
    expect(dnsMocks.resolve4).toHaveBeenCalledTimes(1);
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it('discovers a session without a debug DNS lookup', async () => {
    dnsMocks.resolve4.mockImplementation(
      (_hostname: string, callback: (error: Error | null, addresses: string[]) => void) =>
        callback(null, ['172.17.0.5'])
    );
    dnsMocks.lookup.mockImplementation(
      (
        _hostname: string,
        _options: unknown,
        callback: (
          error: Error | null,
          addresses: Array<{ address: string; family: number }>
        ) => void
      ) => callback(null, [{ address: '172.17.0.5', family: 4 }])
    );
    const session = {
      apiUrl: 'http://stalwart:8080/jmap',
      downloadUrl: 'http://stalwart:8080/jmap/download/{accountId}/{blobId}/{name}',
      uploadUrl: 'http://stalwart:8080/jmap/upload/{accountId}/',
      accounts: {
        'session-account': {
          id: 'session-account',
          name: 'owner@example.test',
          isPersonal: true,
          isReadOnly: false,
          accountCapabilities: {},
        },
      },
      capabilities: {},
    };
    const fetchMock = vi.fn(async (url: string | URL) =>
      String(url).includes('/jmap/session')
        ? new Response(JSON.stringify(session), { status: 200 })
        : new Response('', { status: 404 })
    );
    vi.stubGlobal('fetch', fetchMock);

    try {
      const client = new JMAPClient('http://stalwart:8080', 'token', 'session-account');
      const discovered = await client.getSession();

      expect(discovered.apiUrl).toBe('http://stalwart:8080/jmap');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(dnsMocks.lookup).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
