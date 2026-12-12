import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const RFC_SESSION = {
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

describe('StalwartJMAPProvider getIdentityEmails', () => {
  it('returns the identity addresses of the mail account', async () => {
    const getIdentities = vi
      .fn()
      .mockResolvedValue([{ id: 'identity-1', email: 'user@example.test' }]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(RFC_SESSION),
      getIdentities,
    });

    await expect(provider.getIdentityEmails('login@example.test')).resolves.toEqual([
      'user@example.test',
    ]);
    expect(getIdentities).toHaveBeenCalledWith('jmap-account');
  });
});

describe('StalwartJMAPProvider getAccountMessageTotal', () => {
  it('reads the total of one account-wide query', async () => {
    const queryEmails = vi.fn().mockResolvedValue({ ids: ['message-1'], position: 0, total: 42 });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(RFC_SESSION),
      queryEmails,
    });

    await expect(provider.getAccountMessageTotal('login@example.test')).resolves.toBe(42);
    expect(queryEmails).toHaveBeenCalledWith(
      '',
      expect.objectContaining({ accountId: 'jmap-account', limit: 1, filter: {} })
    );
  });

  it('rejects when the server omits the total instead of reporting an empty mailbox', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(RFC_SESSION),
      queryEmails: vi.fn().mockResolvedValue({ ids: [], position: 0 }),
    });

    await expect(provider.getAccountMessageTotal('login@example.test')).rejects.toThrow(
      'did not report an account message total'
    );
  });

  it('asks the server to calculate the total', async () => {
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, total: 3 });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(RFC_SESSION),
      queryEmails,
    });

    await provider.getAccountMessageTotal('login@example.test');

    expect(queryEmails).toHaveBeenCalledWith(
      '',
      expect.objectContaining({ calculateTotal: true })
    );
  });
});
