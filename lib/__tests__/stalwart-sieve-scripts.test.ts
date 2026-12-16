/**
 * Reading Sieve scripts through the Stalwart JMAP provider.
 *
 * Callers that only need to know which scripts exist can skip downloading the
 * content of every script on the account, so the caller states whether it wants
 * the content.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'account-1' },
  capabilities: {
    'urn:ietf:params:jmap:sieve': { implementation: 'test' },
  },
  accounts: {
    'account-1': {
      accountCapabilities: {
        'urn:ietf:params:jmap:sieve': { maxSizeScriptName: 512 },
      },
    },
  },
};

const SCRIPTS = [
  { id: 'script-1', name: 'mailclient-auto-sort', blobId: 'blob-1', isActive: true },
  { id: 'script-2', name: 'personal', blobId: 'blob-2', isActive: false },
];

/**
 * Builds a provider over a stubbed script listing.
 *
 * Returns:
 *   The provider and the content spy of its client.
 */
function providerWithScripts() {
  const getSieveScriptContent = vi.fn(async (blobId: string) => `content of ${blobId}`);
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getSieveScripts: vi.fn().mockResolvedValue(SCRIPTS),
      getSieveScriptsWithState: vi.fn().mockResolvedValue({ scripts: SCRIPTS, state: 'state-1' }),
      getSieveScriptContent,
    });
  return { provider, getSieveScriptContent };
}

describe('StalwartJMAPProvider getSieveScripts', () => {
  it('reads the content of every script by default', async () => {
    const { provider, getSieveScriptContent } = providerWithScripts();

    const scripts = await provider.getSieveScripts('account-1');

    expect(getSieveScriptContent).toHaveBeenCalledTimes(2);
    expect(scripts.map((script) => script.content)).toEqual([
      'content of blob-1',
      'content of blob-2',
    ]);
  });

  it('skips downloading the blobs when the caller does not need the content', async () => {
    const { provider, getSieveScriptContent } = providerWithScripts();

    const scripts = await provider.getSieveScripts('account-1', { includeContent: false });

    expect(getSieveScriptContent).not.toHaveBeenCalled();
    expect(scripts).toEqual(SCRIPTS);
  });
});

describe('StalwartJMAPProvider getSieveScriptsWithState', () => {
  it('skips blob downloads when the caller does not need the content', async () => {
    const { provider, getSieveScriptContent } = providerWithScripts();

    const result = await provider.getSieveScriptsWithState('account-1', {
      includeContent: false,
    });

    expect(result.state).toBe('state-1');
    expect(getSieveScriptContent).not.toHaveBeenCalled();
    expect(result.scripts).toEqual(SCRIPTS);
  });

  it('fetches a single script content by blob id', async () => {
    const { provider, getSieveScriptContent } = providerWithScripts();

    const content = await provider.getSieveScriptContent('blob-1', 'account-1');

    expect(content).toBe('content of blob-1');
    expect(getSieveScriptContent).toHaveBeenCalledWith('blob-1', 'account-1');
  });

  it('returns the script listing state together with script content', async () => {
    const { provider, getSieveScriptContent } = providerWithScripts();

    const result = await provider.getSieveScriptsWithState('account-1');

    expect(result.state).toBe('state-1');
    expect(getSieveScriptContent).toHaveBeenCalledTimes(2);
    expect(result.scripts.map((script) => script.content)).toEqual([
      'content of blob-1',
      'content of blob-2',
    ]);
  });

  it('propagates a blob download failure so the caller retries later', async () => {
    const provider = new StalwartJMAPProvider();
    (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
      .fn()
      .mockResolvedValue({
        getSession: vi.fn().mockResolvedValue(SESSION),
        getSieveScriptsWithState: vi
          .fn()
          .mockResolvedValue({ scripts: [SCRIPTS[0]], state: 'state-1' }),
        getSieveScriptContent: vi.fn().mockRejectedValue(new Error('blob unavailable')),
      });

    await expect(provider.getSieveScriptsWithState('account-1')).rejects.toThrow(
      'blob unavailable'
    );
  });
});
