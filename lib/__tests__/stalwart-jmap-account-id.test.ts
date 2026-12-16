/**
 * Account id resolution of the Stalwart JMAP provider.
 *
 * The app keys every account by its login address, while JMAP addresses mail
 * data through the id the session reports in `primaryAccounts` (RFC 8620,
 * section 2). Sending identities and Sieve scripts failed on Stalwart 0.16
 * whenever the two differed.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

/**
 * Builds a provider whose JMAP client is the given mock.
 *
 * The account lookup reaches the client through the OAuth client, which is
 * stubbed to run the request with the same mock.
 *
 * Args:
 *   client: Mock standing in for the JMAP client of the account.
 *
 * Returns:
 *   A provider that talks to that client.
 */
function providerWithClient(client: unknown) {
  const provider = new StalwartJMAPProvider();
  const privateProvider = provider as unknown as {
    getClient: () => Promise<unknown>;
    getOAuthClient: () => Promise<unknown>;
  };
  privateProvider.getClient = vi.fn().mockResolvedValue(client);
  privateProvider.getOAuthClient = vi.fn().mockResolvedValue({
    hasValidToken: async () => true,
    handleJMAPRequest: async (requestFn: (c: unknown) => Promise<unknown>) => requestFn(client),
  });
  return provider;
}

/** JMAP answers `primaryAccounts` keyed by capability, not by the name `mail`. */
const RFC_SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  capabilities: {
    'urn:ietf:params:jmap:mail': {},
    'urn:ietf:params:jmap:sieve': { implementation: 'test' },
  },
  accounts: {
    'jmap-account': {
      accountCapabilities: {
        'urn:ietf:params:jmap:mail': {},
        'urn:ietf:params:jmap:sieve': { maxSizeScriptName: 512 },
      },
    },
  },
};

/** A session that lists a shared account before the primary one. */
const SHARED_FIRST_SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'main-account' },
  capabilities: {
    'urn:ietf:params:jmap:mail': {},
    'urn:ietf:params:jmap:sieve': { implementation: 'test' },
  },
  accounts: {
    'shared-account': {
      id: 'shared-account',
      name: 'shared@example.test',
      accountCapabilities: { 'urn:ietf:params:jmap:mail': {} },
    },
    'main-account': {
      id: 'main-account',
      name: 'user@example.test',
      accountCapabilities: {
        'urn:ietf:params:jmap:mail': {},
        'urn:ietf:params:jmap:sieve': { maxSizeScriptName: 512 },
      },
    },
  },
};

describe('StalwartJMAPProvider syncAliases', () => {
  it('writes identities under the mail account id reported by the session', async () => {
    const setIdentities = vi.fn().mockResolvedValue({ created: {}, updated: {} });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(RFC_SESSION),
      setIdentities,
    });

    await provider.syncAliases('login@example.test', [{ email: 'alias@example.test' }]);

    expect(setIdentities).toHaveBeenCalledWith([{ email: 'alias@example.test' }], 'jmap-account');
  });

  it('still accepts a session that spells the mail account as a plain mail key', async () => {
    const setIdentities = vi.fn().mockResolvedValue({ created: {}, updated: {} });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'legacy-account' },
        accounts: { 'legacy-account': {} },
      }),
      setIdentities,
    });

    await provider.syncAliases('account-1', []);

    expect(setIdentities).toHaveBeenCalledWith([], 'legacy-account');
  });
  it('passes removed aliases and protects the primary address when deleting', async () => {
    const setIdentities = vi.fn().mockResolvedValue({ created: {}, updated: {} });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SHARED_FIRST_SESSION),
      setIdentities,
    });

    await provider.syncAliases('login@example.test', [{ email: 'new@example.test' }], {
      removedEmails: ['old@example.test', 'user@example.test'],
    });

    expect(setIdentities).toHaveBeenCalledWith([{ email: 'new@example.test' }], 'main-account', {
      previousEmails: ['old@example.test', 'user@example.test'],
      protectedEmails: ['user@example.test'],
    });
  });
});


describe('StalwartJMAPProvider account selection', () => {
  it('reads the account of the session primary, not the shared account listed first', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SHARED_FIRST_SESSION),
    });

    const account = await provider.getAccount('login@example.test');

    expect(account).toMatchObject({
      id: 'main-account',
      email: 'user@example.test',
    });
  });

  it('writes identities of the session primary even when a shared account comes first', async () => {
    const setIdentities = vi.fn().mockResolvedValue({ created: {}, updated: {} });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SHARED_FIRST_SESSION),
      setIdentities,
    });

    await provider.syncAliases('login@example.test', [{ email: 'alias@example.test' }]);

    expect(setIdentities).toHaveBeenCalledWith([{ email: 'alias@example.test' }], 'main-account');
  });

  it('reads Sieve scripts of the session primary even when a shared account comes first', async () => {
    const getSieveScripts = vi.fn().mockResolvedValue([]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SHARED_FIRST_SESSION),
      getSieveScripts,
    });

    await provider.getSieveScripts('login@example.test');

    expect(getSieveScripts).toHaveBeenCalledWith('main-account');
  });
});

describe('StalwartJMAPProvider Sieve account id', () => {
  /**
   * Builds a JMAP client mock recording the account id of every Sieve call.
   *
   * Returns:
   *   A client mock answering each Sieve method.
   */
  function sieveClient() {
    return {
      getSession: vi.fn().mockResolvedValue(RFC_SESSION),
      getSieveScripts: vi
        .fn()
        .mockResolvedValue([{ id: 'script-1', name: null, blobId: 'blob-1', isActive: true }]),
      getSieveScriptContent: vi.fn().mockResolvedValue('keep;'),
      setSieveScript: vi.fn().mockResolvedValue({ id: 'script-1', blobId: 'blob-1' }),
      deleteSieveScript: vi.fn().mockResolvedValue(undefined),
      validateSieveScript: vi.fn().mockResolvedValue({ valid: true }),
    };
  }

  it('reads scripts from the mail account id', async () => {
    const client = sieveClient();

    const scripts = await providerWithClient(client).getSieveScripts('login@example.test');

    expect(client.getSieveScripts).toHaveBeenCalledWith('jmap-account');
    expect(client.getSieveScriptContent).toHaveBeenCalledWith('blob-1', 'jmap-account');
    expect(scripts[0]?.content).toBe('keep;');
  });

  it('saves a script under the mail account id', async () => {
    const client = sieveClient();

    await providerWithClient(client).createOrUpdateSieveScript({
      accountId: 'login@example.test',
      existingId: 'script-1',
      name: 'filters',
      content: 'keep;',
    });

    expect(client.setSieveScript).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'jmap-account', existingId: 'script-1' })
    );
  });

  it('deletes a script under the mail account id', async () => {
    const client = sieveClient();

    await providerWithClient(client).deleteSieveScript('script-1', 'login@example.test');

    expect(client.deleteSieveScript).toHaveBeenCalledWith('script-1', 'jmap-account');
  });

  it('validates a script under the mail account id', async () => {
    const client = sieveClient();

    await providerWithClient(client).validateSieveScript('keep;', 'login@example.test');

    expect(client.validateSieveScript).toHaveBeenCalledWith('keep;', 'jmap-account');
  });
});
