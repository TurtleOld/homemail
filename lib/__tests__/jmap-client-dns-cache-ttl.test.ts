/**
 * Expiry behaviour of the JMAP client DNS cache.
 *
 * The TTL has to count from the DNS query, not from the last cache hit: when a
 * hit pushed expiry forward, a container that changed address kept answering
 * with the old one for as long as traffic kept coming.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dnsMocks = vi.hoisted(() => ({ resolve4: vi.fn(), lookup: vi.fn() }));

vi.mock('node:dns', () => ({
  resolve4: dnsMocks.resolve4,
  lookup: dnsMocks.lookup,
  setServers: vi.fn(),
}));

import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';

/** Answers DNS queries from this list in order, repeating the last address. */
function dnsAnswers(...addresses: string[]) {
  let call = 0;
  dnsMocks.resolve4.mockImplementation(
    (_hostname: string, callback: (error: Error | null, addresses: string[]) => void) => {
      const address = addresses[Math.min(call, addresses.length - 1)]!;
      call += 1;
      callback(null, [address]);
    }
  );
}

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

function downloadUrl(hostname: string, blobId: string): string {
  return `http://${hostname}:8080/jmap/download/account-1/${blobId}/a.pdf`;
}

describe('JMAP client DNS cache expiry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('serves the cached address inside the TTL without asking DNS again', async () => {
    dnsAnswers('172.17.0.5');
    const client = new JMAPClient('http://stalwart:8080', '', 'token', 'account-1', 'bearer');

    await resolveUrlToIp(client, downloadUrl('stalwart', 'blob-1'));
    vi.advanceTimersByTime(40_000);
    await resolveUrlToIp(client, downloadUrl('stalwart', 'blob-2'));

    expect(dnsMocks.resolve4).toHaveBeenCalledTimes(1);
  });

  it('counts the TTL from the DNS query, so constant traffic still picks up a new address', async () => {
    dnsAnswers('172.17.0.5', '172.17.0.6');
    const client = new JMAPClient(
      'http://homemail-stalwart:8080',
      '',
      'token',
      'account-1',
      'bearer'
    );

    const first = await resolveUrlToIp(client, downloadUrl('homemail-stalwart', 'blob-1'));
    vi.advanceTimersByTime(40_000);
    const cached = await resolveUrlToIp(client, downloadUrl('homemail-stalwart', 'blob-2'));
    vi.advanceTimersByTime(40_000);
    const refreshed = await resolveUrlToIp(client, downloadUrl('homemail-stalwart', 'blob-3'));

    expect(first).toContain('172.17.0.5');
    expect(cached).toContain('172.17.0.5');
    expect(refreshed).toContain('172.17.0.6');
    expect(dnsMocks.resolve4).toHaveBeenCalledTimes(2);
  });
});
