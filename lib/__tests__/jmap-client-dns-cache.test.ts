/**
 * DNS resolution cache of the JMAP client.
 *
 * The cache has to be keyed by hostname: keying it by the full URL keeps one
 * entry per downloaded blob for the life of the process.
 */

import { describe, expect, it, vi } from 'vitest';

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

    const client = new JMAPClient('http://stalwart:8080', '', 'token', 'account-1', 'bearer');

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
});
