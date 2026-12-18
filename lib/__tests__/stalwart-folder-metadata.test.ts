/**
 * Folder metadata exposed by the Stalwart provider.
 *
 * Nested folders need the parent id and the server sort order of every
 * mailbox, both when the list is read and when a folder is created.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'account-1' },
  accounts: { 'account-1': {} },
};

function providerWithClient(client: unknown) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  return provider;
}

describe('StalwartJMAPProvider folder metadata', () => {
  it('keeps parentId and sortOrder in getFolders', async () => {
    const mailboxes = [
      { id: 'inbox-1', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 1 },
      { id: 'projects', name: 'Projects', role: null, parentId: null, sortOrder: 3 },
      { id: 'child', name: 'Child', role: null, parentId: 'projects', sortOrder: 2 },
      { id: 'archive', name: 'Archive', role: 'archive', parentId: null, sortOrder: 4 },
    ];
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getMailboxes: vi.fn().mockResolvedValue(mailboxes),
    });

    const folders = await provider.getFolders('account-1');

    expect(folders).toEqual([
      {
        id: 'inbox-1',
        name: 'Inbox',
        role: 'inbox',
        unreadCount: 0,
        totalCount: 0,
        parentId: undefined,
        sortOrder: 1,
      },
      {
        id: 'projects',
        name: 'Projects',
        role: 'custom',
        unreadCount: 0,
        totalCount: 0,
        parentId: undefined,
        sortOrder: 3,
      },
      {
        id: 'child',
        name: 'Child',
        role: 'custom',
        unreadCount: 0,
        totalCount: 0,
        parentId: 'projects',
        sortOrder: 2,
      },
      {
        id: 'archive',
        name: 'Archive',
        role: 'archive',
        unreadCount: 0,
        totalCount: 0,
        parentId: undefined,
        sortOrder: 4,
      },
    ]);
  });

  it('returns parentId and sortOrder of a created folder', async () => {
    const request = vi.fn().mockResolvedValue({
      methodResponses: [
        ['Mailbox/set', { created: { newFolder: { id: 'child-new' } } }, '0'],
      ],
    });
    const mailboxes = [
      { id: 'projects', name: 'Projects', role: null },
      {
        id: 'child-new',
        name: 'Child',
        role: null,
        parentId: 'projects',
        sortOrder: 7,
        unreadEmails: 0,
      },
    ];
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      request,
      getMailboxes: vi.fn().mockResolvedValue(mailboxes),
    });

    const folder = await provider.createFolder('account-1', 'Child', 'projects');

    expect(request).toHaveBeenCalledWith([
      [
        'Mailbox/set',
        {
          accountId: 'account-1',
          create: { newFolder: { name: 'Child', parentId: 'projects', role: null } },
        },
        '0',
      ],
    ]);
    expect(folder).toMatchObject({
      id: 'child-new',
      name: 'Child',
      role: 'custom',
      parentId: 'projects',
      sortOrder: 7,
    });
  });
});
