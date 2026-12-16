/**
 * Syncing the auto-sort rules to their Sieve script.
 *
 * The sync only looks the managed script up by name, so it must not pay for
 * downloading the content of every script the account holds.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getMailProviderForAccount: vi.fn(),
  loadRules: vi.fn(),
}));

vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/filter-rules-store', () => ({ loadRules: mocks.loadRules }));

import { SIEVE_SCRIPT_NAME, syncRulesToSieve } from '@/lib/sync-rules-to-sieve';

describe('syncRulesToSieve', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('looks the managed script up without downloading script content', async () => {
    const getSieveScripts = vi
      .fn()
      .mockResolvedValue([{ id: 'script-1', name: SIEVE_SCRIPT_NAME, blobId: 'blob-1', isActive: true }]);
    const createOrUpdateSieveScript = vi.fn().mockResolvedValue({ id: 'script-1', blobId: 'blob-2' });
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders: vi.fn().mockResolvedValue([{ id: 'inbox', name: 'Inbox', role: 'inbox' }]),
      getSieveScripts,
      createOrUpdateSieveScript,
    });
    mocks.loadRules.mockResolvedValue([
      {
        id: 'rule-1',
        name: 'Archive letters',
        enabled: true,
        conditions: { logic: 'AND', conditions: [] },
        actions: [{ type: 'moveToFolder', folderId: 'inbox' }],
      },
    ]);

    const result = await syncRulesToSieve('account-1');

    expect(result).toMatchObject({ success: true, ruleCount: 1 });
    expect(getSieveScripts).toHaveBeenCalledWith('account-1', { includeContent: false });
    expect(createOrUpdateSieveScript).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'account-1',
        existingId: 'script-1',
        name: SIEVE_SCRIPT_NAME,
        activate: true,
      })
    );
  });
});
