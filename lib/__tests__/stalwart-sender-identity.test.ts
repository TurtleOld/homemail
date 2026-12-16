/**
 * Sending and saving a draft from a selected sender identity.
 *
 * The composer passes the id of the identity the user picked; the provider has
 * to put that identity's address and display name on the message and submit it
 * as that identity, while refusing ids the account does not own.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'account-1' },
  accounts: { 'account-1': {} },
};

const IDENTITIES = [
  { id: 'identity-main', email: 'user@example.test', name: 'Main User' },
  { id: 'identity-alias', email: 'alias@example.test', name: 'Alias Name' },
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
function providerWithClient(client: Record<string, unknown>) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  vi.spyOn(provider, 'getAccount').mockResolvedValue({
    id: 'account-1',
    email: 'user@example.test',
    displayName: 'Main User',
  });
  return provider;
}

/**
 * Builds the client mock sendMessage needs.
 *
 * Args:
 *   options: Overrides for the request and identities.
 *
 * Returns:
 *   The client mock and its spies.
 */
function sendClient(options: { identities?: typeof IDENTITIES; request?: ReturnType<typeof vi.fn> } = {}) {
  const request =
    options.request ??
    vi.fn().mockResolvedValue({
      methodResponses: [['Email/set', { created: { message1: { id: 'email-1' } } }, '0']],
    });
  const createAndSendEmail = vi.fn().mockResolvedValue('email-1');
  const getIdentities = vi.fn().mockResolvedValue(options.identities ?? IDENTITIES);
  const client = {
    getSession: vi.fn().mockResolvedValue(SESSION),
    getMailboxes: vi.fn().mockResolvedValue([
      { id: 'drafts-1', role: 'drafts' },
      { id: 'sent-1', role: 'sent' },
    ]),
    getIdentities,
    request,
    createAndSendEmail,
  };
  return { client, request, createAndSendEmail, getIdentities };
}

/**
 * Reads the email body created by sendMessage.
 *
 * Args:
 *   request: Request spy of the JMAP client.
 *
 * Returns:
 *   The message1 draft object of the Email/set call.
 */
function createdMessage(request: ReturnType<typeof vi.fn>, key = 'message1') {
  const methodCalls = request.mock.calls[0]![0] as Array<[string, Record<string, any>, string]>;
  return methodCalls[0]![1].create[key] as Record<string, any>;
}

describe('StalwartJMAPProvider sender identity', () => {
  it('sends from the selected identity with its display name', async () => {
    const { client, createAndSendEmail } = sendClient();
    const provider = providerWithClient(client);

    await provider.sendMessage('account-1', {
      to: ['recipient@example.test'],
      subject: 'Hello',
      html: '<p>Hi</p>',
      identityId: 'identity-alias',
    });

    const params = createAndSendEmail.mock.calls[0]![0] as Record<string, any>;
    expect(params.email.from).toEqual([
      { email: 'alias@example.test', name: 'Alias Name' },
    ]);
    expect(params).toMatchObject({
      accountId: 'account-1',
      identityId: 'identity-alias',
      fromEmail: 'alias@example.test',
      sentMailboxId: 'sent-1',
    });
  });

  it('refuses a sender identity that belongs to another account', async () => {
    const { client, createAndSendEmail } = sendClient();
    const provider = providerWithClient(client);

    await expect(
      provider.sendMessage('account-1', {
        to: ['recipient@example.test'],
        subject: 'Hello',
        html: '<p>Hi</p>',
        identityId: 'someone-elses-identity',
      })
    ).rejects.toThrow(/identity/i);
    expect(createAndSendEmail).not.toHaveBeenCalled();
  });

  it('saves a draft with the selected identity address and name', async () => {
    const request = vi.fn().mockResolvedValue({
      methodResponses: [['Email/set', { created: { draft1: { id: 'draft-1' } } }, '0']],
    });
    const { client } = sendClient({ request });
    const provider = providerWithClient({
      ...client,
      getEmails: vi.fn().mockResolvedValue([]),
      destroyEmails: vi.fn().mockResolvedValue(undefined),
    });

    await provider.saveDraft('account-1', {
      to: ['recipient@example.test'],
      subject: '',
      html: '<p>Hi</p>',
      identityId: 'identity-alias',
    });

    const created = createdMessage(request, 'draft1');
    expect(created.from).toEqual([
      { email: 'alias@example.test', name: 'Alias Name' },
    ]);
    expect(created.subject).toBe('');
  });

  it('refuses a restored attachment blob that is not part of the draft being replaced', async () => {
    const request = vi.fn();
    const { client } = sendClient({ request });
    const provider = providerWithClient({
      ...client,
      getEmails: vi.fn(async (_ids: string[], args?: { properties?: string[] }) =>
        args?.properties?.includes('bodyStructure')
          ? [{ id: 'draft-1', bodyStructure: { partId: 'body', type: 'text/html' } }]
          : [{ id: 'draft-1', keywords: { $draft: true }, mailboxIds: { 'drafts-1': true } }]
      ),
      destroyEmails: vi.fn().mockResolvedValue(undefined),
    });

    await expect(
      provider.saveDraft('account-1', {
        id: 'draft-1',
        to: ['recipient@example.test'],
        subject: 'Report',
        html: '<p>Hi</p>',
        attachments: [
          { filename: 'secret.pdf', mime: 'application/pdf', blobId: 'foreign-blob' },
        ],
      })
    ).rejects.toThrow(/blob|attachment/i);
    expect(request).not.toHaveBeenCalled();
  });

  it('does not send a draft from an identity the account does not own', async () => {
    const request = vi.fn();
    const { client } = sendClient({ request });
    const provider = providerWithClient({ ...client, getEmails: vi.fn() });

    await expect(
      provider.saveDraft('account-1', {
        to: ['recipient@example.test'],
        subject: '',
        html: '<p>Hi</p>',
        identityId: 'unknown-identity',
      })
    ).rejects.toThrow(/identity/i);
    expect(request).not.toHaveBeenCalled();
  });
});
