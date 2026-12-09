/**
 * Folder updates and deletions of the Stalwart JMAP provider.
 *
 * `Mailbox/set` reports a refused change in `notUpdated`/`notDestroyed` while
 * the response itself stays successful (RFC 8620, section 5.3), so ignoring
 * those maps reports a folder change that never happened.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  accounts: { 'jmap-account': {} },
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
 * Builds a JMAP client mock serving one system and one custom folder.
 *
 * Args:
 *   request: `Mailbox/set` responder of the client.
 *
 * Returns:
 *   A client mock recording the folder requests.
 */
function folderClient(request: ReturnType<typeof vi.fn>) {
  return {
    getSession: vi.fn().mockResolvedValue(SESSION),
    getMailboxes: vi.fn().mockResolvedValue([
      { id: 'inbox-1', name: 'Inbox', role: 'inbox' },
      { id: 'folder-1', name: 'Renamed', role: null, unreadEmails: 0 },
    ]),
    request,
  };
}

describe('StalwartJMAPProvider updateFolder', () => {
  it('reports a refused rename instead of returning the unchanged folder', async () => {
    const request = vi.fn().mockResolvedValue({
      methodResponses: [
        ['Mailbox/set', { notUpdated: { 'folder-1': { type: 'forbidden' } } }, '0'],
      ],
    });

    await expect(
      providerWithClient(folderClient(request)).updateFolder('account-1', 'folder-1', {
        name: 'Renamed',
      })
    ).rejects.toThrow(/folder-1/);
  });

  it('returns the folder when the server applied the update', async () => {
    const request = vi.fn().mockResolvedValue({
      methodResponses: [['Mailbox/set', { updated: { 'folder-1': null } }, '0']],
    });

    const folder = await providerWithClient(folderClient(request)).updateFolder(
      'account-1',
      'folder-1',
      { name: 'Renamed' }
    );

    expect(folder).toMatchObject({ id: 'folder-1', name: 'Renamed' });
  });
});

describe('StalwartJMAPProvider deleteFolder', () => {
  it('reports a refused deletion instead of reporting success', async () => {
    const request = vi.fn().mockResolvedValue({
      methodResponses: [
        ['Mailbox/set', { notDestroyed: { 'folder-1': { type: 'mailboxHasEmail' } } }, '0'],
      ],
    });

    await expect(
      providerWithClient(folderClient(request)).deleteFolder('account-1', 'folder-1')
    ).rejects.toThrow(/folder-1/);
  });

  it('resolves when the server destroyed the folder', async () => {
    const request = vi.fn().mockResolvedValue({
      methodResponses: [['Mailbox/set', { destroyed: ['folder-1'] }, '0']],
    });

    await expect(
      providerWithClient(folderClient(request)).deleteFolder('account-1', 'folder-1')
    ).resolves.toBeUndefined();
  });
});
