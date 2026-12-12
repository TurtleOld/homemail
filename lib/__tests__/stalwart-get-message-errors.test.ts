import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  accounts: { 'login@example.test': {} },
};

/**
 * Builds a provider whose JMAP client is the given mock.
 *
 * Args:
 *   client: Mock standing in for the JMAP client of the account.
 *
 * Returns:
 *   A provider that talks to that client.
 */
function providerWithClient(client: unknown) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  return provider;
}

/**
 * Builds an email the mapper cannot read.
 *
 * Args:
 *   id: Id of the message.
 *
 * Returns:
 *   An Email/get object whose recipient list is not the array JMAP requires.
 */
function unreadableEmail(id: string) {
  return {
    id,
    threadId: 'thread-1',
    mailboxIds: { 'jmap-account': true },
    keywords: {},
    size: 42,
    receivedAt: '2026-07-18T10:00:00Z',
    subject: 'Broken message',
    to: 'not-a-list',
  };
}

describe('StalwartJMAPProvider getMessage failures', () => {
  it('returns null only when the server reports no such message', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([]),
    });

    await expect(provider.getMessage('login@example.test', 'missing')).resolves.toBeNull();
  });

  it('propagates a server failure instead of reporting a missing message', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockRejectedValue(new Error('JMAP request failed: 502 Bad Gateway')),
    });

    await expect(provider.getMessage('login@example.test', 'message-1')).rejects.toThrow(
      'JMAP request failed'
    );
  });

  it('propagates a message it cannot map instead of reporting it as missing', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([unreadableEmail('message-1')]),
    });

    await expect(provider.getMessage('login@example.test', 'message-1')).rejects.toBeInstanceOf(
      TypeError
    );
  });

  it('propagates a network failure instead of reporting a missing message', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockRejectedValue(new TypeError('fetch failed')),
    });

    await expect(provider.getMessage('login@example.test', 'message-1')).rejects.toThrow(
      'fetch failed'
    );
  });
});
