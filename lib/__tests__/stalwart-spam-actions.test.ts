/**
 * Spam and not-spam actions of the Stalwart JMAP provider.
 *
 * A message marked as spam carries the `$junk` keyword and sits in the Spam
 * mailbox; marking it as not spam clears `$junk`, sets `$notjunk` and moves
 * it back to Inbox. When the account has no Spam mailbox the request must
 * fail instead of silently doing nothing.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  SpamFolderUnavailableError,
  StalwartJMAPProvider,
} from '@/providers/stalwart-jmap/stalwart-provider';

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

function mailClient(mailboxes: Array<{ id: string; name: string; role?: string }>) {
  return {
    getSession: vi.fn().mockResolvedValue(SESSION),
    getMailboxes: vi.fn().mockResolvedValue(mailboxes),
    getEmails: vi.fn().mockResolvedValue([]),
    bulkSetEmails: vi.fn().mockResolvedValue(undefined),
  };
}

const INBOX = { id: 'inbox-1', name: 'Inbox', role: 'inbox' };
const SPAM = { id: 'spam-1', name: 'Junk', role: 'junk' };
const PROJECTS = { id: 'projects-1', name: 'Projects' };

describe('StalwartJMAPProvider spam action', () => {
  it('adds the $junk keyword and moves messages into the spam mailbox', async () => {
    const client = mailClient([INBOX, SPAM, PROJECTS]);

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1', 'msg-2'],
      action: 'spam',
    });

    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'msg-1': {
          'mailboxIds/spam-1': true,
          'mailboxIds/inbox-1': null,
          'keywords/$junk': true,
          'keywords/$notjunk': null,
        },
        'msg-2': {
          'mailboxIds/spam-1': true,
          'mailboxIds/inbox-1': null,
          'keywords/$junk': true,
          'keywords/$notjunk': null,
        },
      },
      'account-1'
    );
  });

  it('clears the configured source folder instead of inbox', async () => {
    const client = mailClient([INBOX, SPAM, PROJECTS]);

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'spam',
      payload: { sourceFolderId: 'projects-1' },
    });

    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'msg-1': {
          'mailboxIds/spam-1': true,
          'mailboxIds/projects-1': null,
          'keywords/$junk': true,
          'keywords/$notjunk': null,
        },
      },
      'account-1'
    );
  });

  it('clears $notjunk when a message marked not spam is sent to spam again', async () => {
    const client = mailClient([INBOX, SPAM]);
    const provider = providerWithClient(client);

    await provider.bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'notSpam',
      payload: { sourceFolderId: 'spam-1' },
    });
    await provider.bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'spam',
      payload: { sourceFolderId: 'inbox-1' },
    });

    expect(client.bulkSetEmails).toHaveBeenLastCalledWith(
      {
        'msg-1': {
          'mailboxIds/spam-1': true,
          'mailboxIds/inbox-1': null,
          'keywords/$junk': true,
          'keywords/$notjunk': null,
        },
      },
      'account-1'
    );
  });

  it('reports a missing spam folder instead of doing nothing', async () => {
    const client = mailClient([INBOX, PROJECTS]);

    await expect(
      providerWithClient(client).bulkUpdateMessages('account-1', {
        ids: ['msg-1'],
        action: 'spam',
      })
    ).rejects.toBeInstanceOf(SpamFolderUnavailableError);

    expect(client.bulkSetEmails).not.toHaveBeenCalled();
  });
});

describe('StalwartJMAPProvider not-spam action', () => {
  it('clears $junk, sets $notjunk and moves the message back to inbox', async () => {
    const client = mailClient([INBOX, SPAM]);

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'notSpam',
      payload: { sourceFolderId: 'spam-1' },
    });

    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'msg-1': {
          'mailboxIds/inbox-1': true,
          'mailboxIds/spam-1': null,
          'keywords/$junk': null,
          'keywords/$notjunk': true,
        },
      },
      'account-1'
    );
  });

  it('removes the spam mailbox when no source folder was sent', async () => {
    const client = mailClient([INBOX, SPAM]);

    await providerWithClient(client).bulkUpdateMessages('account-1', {
      ids: ['msg-1'],
      action: 'notSpam',
    });

    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'msg-1': {
          'mailboxIds/inbox-1': true,
          'mailboxIds/spam-1': null,
          'keywords/$junk': null,
          'keywords/$notjunk': true,
        },
      },
      'account-1'
    );
  });
});
