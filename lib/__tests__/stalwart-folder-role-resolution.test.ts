/**
 * Folder role resolution of the Stalwart provider.
 *
 * Stalwart 0.16 reports opaque mailbox ids, so a request naming a system
 * folder by its role has to be resolved to the real mailbox before it reaches
 * a JMAP query or update.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'jmap-account' },
  accounts: { 'jmap-account': {} },
};

const MAILBOXES = [
  { id: 'mailbox-inbox', name: 'Inbox', role: 'inbox' },
  { id: 'mailbox-spam', name: 'Junk', role: 'junk' },
  { id: 'mailbox-archive', name: 'Archive', role: 'archive' },
  { id: 'mailbox-custom', name: 'Projects' },
];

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

describe('StalwartJMAPProvider folder role resolution', () => {
  it('resolves the inbox role when listing messages', async () => {
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, total: 0 });
    const getEmails = vi.fn().mockResolvedValue([]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getMailboxes: vi.fn().mockResolvedValue(MAILBOXES),
      queryEmails,
      getEmails,
    });

    await provider.getMessages('login@example.test', 'inbox', { limit: 10 });

    expect(queryEmails.mock.calls[0][0]).toBe('mailbox-inbox');
    expect(queryEmails.mock.calls[0][1].filter).toEqual({ inMailbox: 'mailbox-inbox' });
  });

  it('resolves the spam role to the mailbox the server calls junk', async () => {
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, total: 0 });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getMailboxes: vi.fn().mockResolvedValue(MAILBOXES),
      queryEmails,
      getEmails: vi.fn().mockResolvedValue([]),
    });

    await provider.getMessageIds('login@example.test', 'spam');

    expect(queryEmails.mock.calls[0][0]).toBe('mailbox-spam');
    expect(queryEmails.mock.calls[0][1].filter).toEqual({ inMailbox: 'mailbox-spam' });
  });

  it('resolves a role-like destination when moving messages', async () => {
    const bulkSetEmails = vi.fn().mockResolvedValue(undefined);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getMailboxes: vi.fn().mockResolvedValue(MAILBOXES),
      getEmails: vi
        .fn()
        .mockResolvedValue([{ id: 'message-1', mailboxIds: { 'mailbox-inbox': true } }]),
      bulkSetEmails,
    });

    await provider.bulkUpdateMessages('login@example.test', {
      ids: ['message-1'],
      action: 'move',
      payload: { folderId: 'archive' },
    });

    expect(bulkSetEmails).toHaveBeenCalledWith(
      {
        'message-1': {
          'mailboxIds/mailbox-inbox': null,
          'mailboxIds/mailbox-archive': true,
        },
      },
      'jmap-account'
    );
  });

  it('leaves a concrete mailbox id untouched without listing mailboxes', async () => {
    const getMailboxes = vi.fn();
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, total: 0 });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getMailboxes,
      queryEmails,
      getEmails: vi.fn().mockResolvedValue([]),
    });

    await provider.getMessages('login@example.test', 'mailbox-custom', { limit: 10 });

    expect(getMailboxes).not.toHaveBeenCalled();
    expect(queryEmails.mock.calls[0][1].filter).toEqual({ inMailbox: 'mailbox-custom' });
  });
});
