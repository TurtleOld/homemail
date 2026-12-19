/**
 * Delete behaviour of the bulk action of the Stalwart provider.
 *
 * Deleting from a normal folder only fills the trash, so a request that is
 * retried after a partial failure cannot turn the messages it already moved
 * into a permanent delete.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'account-1' },
  accounts: { 'account-1': {} },
};

const TRASH = { id: 'trash-1', name: 'Trash', role: 'trash' };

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
 * Builds a JMAP client mock for one account holding a trash folder.
 *
 * Args:
 *   emails: Messages the account returns for the requested ids.
 *
 * Returns:
 *   A client mock recording the move and destroy operations.
 */
function deleteClient(emails: Array<{ id: string; mailboxIds: Record<string, boolean> }>) {
  return {
    getSession: vi.fn().mockResolvedValue(SESSION),
    getMailboxes: vi.fn().mockResolvedValue([TRASH]),
    getEmails: vi.fn().mockResolvedValue(emails),
    bulkSetEmails: vi.fn().mockResolvedValue(undefined),
    destroyEmails: vi.fn().mockResolvedValue(undefined),
  };
}

describe('StalwartJMAPProvider bulk delete', () => {
  it('only moves messages into the trash when the request came from another folder', async () => {
    const client = deleteClient([
      { id: 'message-1', mailboxIds: { 'inbox-1': true } },
      // Already trashed by the batch this request retries.
      { id: 'message-2', mailboxIds: { 'trash-1': true } },
    ]);
    const provider = providerWithClient(client);

    await provider.bulkUpdateMessages('account-1', {
      ids: ['message-1', 'message-2'],
      action: 'delete',
      payload: { sourceFolderId: 'inbox-1' },
    });

    expect(client.destroyEmails).not.toHaveBeenCalled();
    expect(client.getEmails).not.toHaveBeenCalled();
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'message-1': { 'mailboxIds/trash-1': true, 'mailboxIds/inbox-1': null },
        'message-2': { 'mailboxIds/trash-1': true, 'mailboxIds/inbox-1': null },
      },
      'account-1'
    );
  });

  it('resolves a system role source folder before moving messages to the trash', async () => {
    const inbox = { id: 'inbox-1', name: 'Inbox', role: 'inbox' };
    const client = {
      ...deleteClient([{ id: 'message-1', mailboxIds: { 'inbox-1': true } }]),
      getMailboxes: vi.fn().mockResolvedValue([inbox, TRASH]),
    };
    const provider = providerWithClient(client);

    await provider.bulkUpdateMessages('account-1', {
      ids: ['message-1'],
      action: 'delete',
      payload: { sourceFolderId: 'inbox' },
    });

    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'message-1': {
          'mailboxIds/trash-1': true,
          'mailboxIds/inbox-1': null,
        },
      },
      'account-1'
    );
  });

  it('destroys messages when the source folder role resolves to the trash', async () => {
    const client = deleteClient([{ id: 'message-1', mailboxIds: { 'trash-1': true } }]);
    const provider = providerWithClient(client);

    await provider.bulkUpdateMessages('account-1', {
      ids: ['message-1'],
      action: 'delete',
      payload: { sourceFolderId: 'trash' },
    });

    expect(client.destroyEmails).toHaveBeenCalledWith(['message-1'], 'account-1');
    expect(client.bulkSetEmails).not.toHaveBeenCalled();
  });

  it('destroys messages when the delete was started inside the trash', async () => {
    const client = deleteClient([{ id: 'message-1', mailboxIds: { 'trash-1': true } }]);
    const provider = providerWithClient(client);

    await provider.bulkUpdateMessages('account-1', {
      ids: ['message-1'],
      action: 'delete',
      payload: { sourceFolderId: 'trash-1' },
    });

    expect(client.destroyEmails).toHaveBeenCalledWith(['message-1'], 'account-1');
    expect(client.bulkSetEmails).not.toHaveBeenCalled();
  });

  it('moves every requested id into the trash with one idempotent patch', async () => {
    const client = deleteClient([{ id: 'message-1', mailboxIds: { 'inbox-1': true } }]);
    const provider = providerWithClient(client);

    await provider.bulkUpdateMessages('account-1', {
      ids: ['message-1', 'message-gone'],
      action: 'delete',
      payload: { sourceFolderId: 'inbox-1' },
    });

    expect(client.destroyEmails).not.toHaveBeenCalled();
    expect(client.getEmails).not.toHaveBeenCalled();
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      {
        'message-1': { 'mailboxIds/trash-1': true, 'mailboxIds/inbox-1': null },
        'message-gone': { 'mailboxIds/trash-1': true, 'mailboxIds/inbox-1': null },
      },
      'account-1'
    );
  });

  it('does not ask to destroy a message the trash no longer holds', async () => {
    const client = deleteClient([]);
    const provider = providerWithClient(client);

    await provider.bulkUpdateMessages('account-1', {
      ids: ['message-gone'],
      action: 'delete',
      payload: { sourceFolderId: 'trash-1' },
    });

    expect(client.destroyEmails).not.toHaveBeenCalled();
    expect(client.bulkSetEmails).not.toHaveBeenCalled();
  });

  it('treats a delete without a source folder as a move, never as a purge', async () => {
    const client = deleteClient([{ id: 'message-1', mailboxIds: { 'trash-1': true } }]);
    const provider = providerWithClient(client);

    await provider.bulkUpdateMessages('account-1', {
      ids: ['message-1'],
      action: 'delete',
    });

    expect(client.destroyEmails).not.toHaveBeenCalled();
    expect(client.bulkSetEmails).toHaveBeenCalledWith(
      { 'message-1': { mailboxIds: { 'trash-1': true } } },
      'account-1'
    );
  });
});
