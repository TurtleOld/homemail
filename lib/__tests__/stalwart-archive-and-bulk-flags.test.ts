/**
 * Archive and bulk flag behaviour of the Stalwart JMAP provider.
 *
 * JMAP answers `Email/get` in an arbitrary order and omits the ids it cannot
 * find, so flag patches must be keyed by email id. Archiving must never fall
 * back to the trash mailbox or to an empty `mailboxIds`, which RFC 8621
 * servers reject.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  ArchiveFolderUnavailableError,
  StalwartJMAPProvider,
} from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'account-1' },
  accounts: { 'account-1': {} },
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
 * Builds a JMAP client mock for one account.
 *
 * Args:
 *   options: Mailboxes, emails and the `Mailbox/set` responder to serve.
 *
 * Returns:
 *   A client mock recording the folder and email operations.
 */
function mailClient(options: {
  mailboxes: Array<{ id: string; name: string; role?: string }>;
  emails?: Array<{
    id: string;
    keywords?: Record<string, boolean>;
    mailboxIds?: Record<string, boolean>;
  }>;
  request?: ReturnType<typeof vi.fn>;
}) {
  return {
    getSession: vi.fn().mockResolvedValue(SESSION),
    getMailboxes: vi.fn().mockResolvedValue(options.mailboxes),
    getEmails: vi.fn().mockResolvedValue(options.emails ?? []),
    setEmailFlags: vi.fn().mockResolvedValue(undefined),
    bulkSetEmails: vi.fn().mockResolvedValue(undefined),
    request: options.request ?? vi.fn(),
  };
}

/** A trash folder whose name alone would pass for an archive folder. */
const TRASH = { id: 'trash-1', name: 'Archived Trash', role: 'trash' };
/** An archive folder whose name says nothing about archiving. */
const ARCHIVE = { id: 'archive-1', name: 'Архив', role: 'archive' };
const INBOX = { id: 'inbox-1', name: 'Inbox', role: 'inbox' };

describe('StalwartJMAPProvider folders', () => {
  it('keeps the archive role reported by the server', async () => {
    const provider = providerWithClient(mailClient({ mailboxes: [INBOX, ARCHIVE, TRASH] }));

    const folders = await provider.getFolders('account-1');

    expect(folders.map((folder) => [folder.id, folder.role])).toEqual([
      ['inbox-1', 'inbox'],
      ['archive-1', 'archive'],
      ['trash-1', 'trash'],
    ]);
  });
});

describe('StalwartJMAPProvider bulk archive', () => {
  it('prefers the archive role over a trash folder named like an archive', async () => {
    const client = mailClient({
      mailboxes: [TRASH, ARCHIVE, INBOX],
      emails: [
        { id: 'msg-2', mailboxIds: { 'inbox-1': true } },
        { id: 'msg-1', mailboxIds: { 'inbox-1': true } },
      ],
    });

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1', 'msg-2'],
      action: 'archive',
    });

    expect(client.getEmails).not.toHaveBeenCalled();
    expect(client.bulkSetEmails).toHaveBeenCalledTimes(1);
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'msg-1': { 'mailboxIds/archive-1': true, 'mailboxIds/inbox-1': null },
        'msg-2': { 'mailboxIds/archive-1': true, 'mailboxIds/inbox-1': null },
      },
      'account-1'
    );
  });

  it('clears the configured source folder instead of inbox', async () => {
    const projects = { id: 'projects-1', name: 'Projects' };
    const client = mailClient({
      mailboxes: [TRASH, ARCHIVE, INBOX, projects],
      emails: [{ id: 'msg-1', mailboxIds: { 'projects-1': true, 'inbox-1': true } }],
    });

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'archive',
      payload: { sourceFolderId: 'projects-1' },
    });

    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      { 'msg-1': { 'mailboxIds/archive-1': true, 'mailboxIds/projects-1': null } },
      'account-1'
    );
  });

  it('keeps an already archived message archived on a repeated run', async () => {
    const projects = { id: 'projects-1', name: 'Projects' };
    const client = mailClient({
      mailboxes: [TRASH, ARCHIVE, INBOX, projects],
      emails: [{ id: 'msg-1', mailboxIds: { 'archive-1': true } }],
    });

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'archive',
      payload: { sourceFolderId: 'projects-1' },
    });

    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      { 'msg-1': { 'mailboxIds/archive-1': true, 'mailboxIds/projects-1': null } },
      'account-1'
    );
  });

  it('creates the archive folder when the account has none', async () => {
    const request = vi.fn().mockResolvedValue({
      methodResponses: [['Mailbox/set', { created: { archive: { id: 'archive-new' } } }, '0']],
    });
    const client = mailClient({
      mailboxes: [TRASH, INBOX],
      emails: [{ id: 'msg-1', mailboxIds: { 'inbox-1': true } }],
      request,
    });

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'archive',
    });

    expect(request).toHaveBeenCalledWith([
      [
        'Mailbox/set',
        {
          accountId: 'account-1',
          create: { archive: { name: 'Archive', role: 'archive' } },
        },
        '0',
      ],
    ]);
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      { 'msg-1': { 'mailboxIds/archive-new': true, 'mailboxIds/inbox-1': null } },
      'account-1'
    );
  });

  it('falls back to a folder without the role when the server refuses the role', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        methodResponses: [
          ['Mailbox/set', { notCreated: { archive: { type: 'invalidProperties' } } }, '0'],
        ],
      })
      .mockResolvedValueOnce({
        methodResponses: [['Mailbox/set', { created: { archive: { id: 'archive-plain' } } }, '0']],
      });
    const client = mailClient({
      mailboxes: [TRASH, INBOX],
      emails: [{ id: 'msg-1', mailboxIds: { 'inbox-1': true } }],
      request,
    });

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'archive',
    });

    expect(request.mock.calls[1][0]).toEqual([
      [
        'Mailbox/set',
        {
          accountId: 'account-1',
          create: { archive: { name: 'Archive', role: null } },
        },
        '0',
      ],
    ]);
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      { 'msg-1': { 'mailboxIds/archive-plain': true, 'mailboxIds/inbox-1': null } },
      'account-1'
    );
  });

  it('re-reads the folders when a parallel request created the archive folder', async () => {
    const client = mailClient({
      mailboxes: [TRASH, INBOX],
      emails: [{ id: 'msg-1', mailboxIds: { 'inbox-1': true } }],
      request: vi.fn().mockResolvedValue({
        methodResponses: [
          ['Mailbox/set', { notCreated: { archive: { type: 'alreadyExists' } } }, '0'],
        ],
      }),
    });
    client.getMailboxes.mockResolvedValueOnce([TRASH, INBOX]).mockResolvedValueOnce([
      TRASH,
      ARCHIVE,
      INBOX,
    ]);

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'archive',
    });

    expect(client.getMailboxes).toHaveBeenCalledTimes(2);
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      { 'msg-1': { 'mailboxIds/archive-1': true, 'mailboxIds/inbox-1': null } },
      'account-1'
    );
  });

  it('propagates the listing failure instead of reporting a missing folder', async () => {
    const client = mailClient({
      mailboxes: [TRASH, INBOX],
      emails: [{ id: 'msg-1', mailboxIds: { 'inbox-1': true } }],
      request: vi.fn().mockResolvedValue({
        methodResponses: [
          ['Mailbox/set', { notCreated: { archive: { type: 'invalidProperties' } } }, '0'],
        ],
      }),
    });
    const listingFailure = new Error('fetch failed');
    client.getMailboxes.mockResolvedValueOnce([TRASH, INBOX]).mockRejectedValueOnce(listingFailure);

    await expect(
      providerWithClient(client).bulkUpdateMessages('account-1', {
        ids: ['msg-1'],
        action: 'archive',
      })
    ).rejects.toBe(listingFailure);

    expect(client.bulkSetEmails).not.toHaveBeenCalled();
  });

  it('propagates a failed create request instead of reporting a missing folder', async () => {
    const createFailure = new Error('fetch failed');
    const request = vi.fn().mockRejectedValue(createFailure);
    const client = mailClient({
      mailboxes: [TRASH, INBOX],
      emails: [{ id: 'msg-1', mailboxIds: { 'inbox-1': true } }],
      request,
    });

    await expect(
      providerWithClient(client).bulkUpdateMessages('account-1', {
        ids: ['msg-1'],
        action: 'archive',
      })
    ).rejects.toBe(createFailure);

    expect(request).toHaveBeenCalledTimes(1);
    expect(client.bulkSetEmails).not.toHaveBeenCalled();
  });

  it('reports a missing archive folder instead of sending an empty mailbox set', async () => {
    const client = mailClient({
      mailboxes: [TRASH, INBOX],
      emails: [{ id: 'msg-1', mailboxIds: { 'inbox-1': true } }],
      request: vi.fn().mockResolvedValue({
        methodResponses: [
          ['Mailbox/set', { notCreated: { archive: { type: 'invalidProperties' } } }, '0'],
        ],
      }),
    });

    await expect(
      providerWithClient(client).bulkUpdateMessages('account-1', {
        ids: ['msg-1'],
        action: 'archive',
      })
    ).rejects.toThrow(ArchiveFolderUnavailableError);

    expect(client.bulkSetEmails).not.toHaveBeenCalled();
  });
});

describe('StalwartJMAPProvider folder deletion', () => {
  it('refuses to delete the archive folder', async () => {
    const client = mailClient({ mailboxes: [TRASH, ARCHIVE, INBOX] });

    await expect(
      providerWithClient(client).deleteFolder('account-1', 'archive-1')
    ).rejects.toThrow('Cannot delete system folder');

    expect(client.request).not.toHaveBeenCalled();
  });
});

describe('StalwartJMAPProvider bulk flags', () => {
  it('patches keywords of every selected email without reading the current keyword map', async () => {
    const client = mailClient({
      mailboxes: [INBOX],
      emails: [{ id: 'msg-2', keywords: { $flagged: true } }, { id: 'msg-1', keywords: {} }],
    });

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1', 'msg-2'],
      action: 'markRead',
    });

    expect(client.getEmails).not.toHaveBeenCalled();
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'msg-1': { 'keywords/$seen': true },
        'msg-2': { 'keywords/$seen': true },
      },
      'account-1'
    );
  });

  it('removes a keyword with a null patch value', async () => {
    const client = mailClient({ mailboxes: [INBOX], emails: [] });

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1', 'msg-2'],
      action: 'markUnread',
    });

    expect(client.getEmails).not.toHaveBeenCalled();
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'msg-1': { 'keywords/$seen': null },
        'msg-2': { 'keywords/$seen': null },
      },
      'account-1'
    );
  });

  it('patches each flag action with its own keyword path', async () => {
    const cases: Array<[string, Record<string, boolean | null>]> = [
      ['star', { 'keywords/$flagged': true }],
      ['unstar', { 'keywords/$flagged': null }],
      ['markImportant', { 'keywords/$important': true }],
      ['unmarkImportant', { 'keywords/$important': null }],
    ];

    for (const [action, patch] of cases) {
      const client = mailClient({ mailboxes: [INBOX], emails: [] });
      await providerWithClient(client).bulkUpdateMessages('account-1', {
        ids: ['msg-1'],
        action: action as 'star',
      });
      expect(client.bulkSetEmails).toHaveBeenCalledWith({ 'msg-1': patch }, 'account-1');
    }
  });

  it('does not send an update when no ids were selected', async () => {
    const client = mailClient({ mailboxes: [INBOX], emails: [] });

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: [],
      action: 'markRead',
    });

    expect(client.bulkSetEmails).not.toHaveBeenCalled();
  });
});

describe('StalwartJMAPProvider bulk move', () => {
  it('skips writing when the move targets the folder the message is already in', async () => {
    const client = mailClient({ mailboxes: [INBOX, ARCHIVE] });

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'move',
      payload: { folderId: 'archive-1', sourceFolderId: 'archive-1' },
    });

    expect(client.getEmails).not.toHaveBeenCalled();
    expect(client.bulkSetEmails).not.toHaveBeenCalled();
  });

  it('splits mailboxIds reads by the session maxObjectsInGet', async () => {
    const getEmails = vi.fn(async (batch: string[]) =>
      batch.map((id) => ({ id, mailboxIds: { 'inbox-1': true } }))
    );
    const client = {
      ...mailClient({ mailboxes: [INBOX, ARCHIVE] }),
      getSession: vi.fn().mockResolvedValue({
        ...SESSION,
        capabilities: { 'urn:ietf:params:jmap:core': { maxObjectsInGet: 2 } },
      }),
      getEmails,
    };

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1', 'msg-2', 'msg-3'],
      action: 'move',
      payload: { folderId: 'archive-1' },
    });

    expect(getEmails.mock.calls.map(([batch]) => batch)).toEqual([
      ['msg-1', 'msg-2'],
      ['msg-3'],
    ]);
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'msg-1': { 'mailboxIds/inbox-1': null, 'mailboxIds/archive-1': true },
        'msg-2': { 'mailboxIds/inbox-1': null, 'mailboxIds/archive-1': true },
        'msg-3': { 'mailboxIds/inbox-1': null, 'mailboxIds/archive-1': true },
      },
      'account-1'
    );
  });

  it('reads the current mailboxes and patches individual keys when no source folder is given', async () => {
    const client = mailClient({
      mailboxes: [INBOX, ARCHIVE],
      emails: [
        { id: 'msg-1', mailboxIds: { 'inbox-1': true } },
        { id: 'msg-2', mailboxIds: { 'archive-1': true } },
        { id: 'msg-3', mailboxIds: { 'inbox-1': true, 'archive-1': true } },
      ],
    });

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1', 'msg-2', 'msg-3'],
      action: 'move',
      payload: { folderId: 'archive-1' },
    });

    expect(client.getEmails).toHaveBeenCalledWith(['msg-1', 'msg-2', 'msg-3'], {
      accountId: 'account-1',
      properties: ['mailboxIds'],
    });
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'msg-1': { 'mailboxIds/inbox-1': null, 'mailboxIds/archive-1': true },
        'msg-3': { 'mailboxIds/inbox-1': null, 'mailboxIds/archive-1': true },
      },
      'account-1'
    );
  });
});

describe('StalwartJMAPProvider updateMessageFlags', () => {
  it('patches a single message flag without reading the current keyword map', async () => {
    const client = mailClient({ mailboxes: [INBOX] });

    await providerWithClient(client).updateMessageFlags('account-1', 'msg-1', {
      unread: false,
      starred: true,
    });

    expect(client.getEmails).not.toHaveBeenCalled();
    expect(client.setEmailFlags).toHaveBeenCalledWith('msg-1', {
      accountId: 'account-1',
      'keywords/$seen': true,
      'keywords/$flagged': true,
    });
  });

  it('removes cleared flags with null patch values', async () => {
    const client = mailClient({ mailboxes: [INBOX] });

    await providerWithClient(client).updateMessageFlags('account-1', 'msg-1', {
      unread: true,
      starred: false,
      important: false,
    });

    expect(client.setEmailFlags).toHaveBeenCalledWith('msg-1', {
      accountId: 'account-1',
      'keywords/$seen': null,
      'keywords/$flagged': null,
      'keywords/$important': null,
    });
  });
});
