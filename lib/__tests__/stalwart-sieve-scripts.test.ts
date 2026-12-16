/**
 * Reading Sieve scripts through the Stalwart JMAP provider.
 *
 * Synchronising the auto-sort rules only needs to know which script holds them;
 * downloading the content of every script on the account for that is wasted
 * traffic, so the caller states whether it wants the content.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'account-1' },
  accounts: { 'account-1': {} },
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
