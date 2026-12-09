/**
 * Importing a message into a mailbox through the Stalwart JMAP provider.
 *
 * RFC 8621 (section 4.6) forbids setting `attachments` next to `bodyStructure`
 * and requires every `keywords` value to be `true` (section 4.1.1).
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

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
 * Builds the JMAP client mock an import needs.
 *
 * Args:
 *   uploadBlob: Blob upload mock, returning the id of the stored content.
 *
 * Returns:
 *   A client mock serving one inbox and recording the `Email/set` request.
 */
function importClient(uploadBlob = vi.fn().mockResolvedValue('blob-1')) {
  const request = vi.fn().mockResolvedValue({
    methodResponses: [['Email/set', { created: { message1: { id: 'email-1' } } }, '0']],
  });

  return {
    getSession: vi.fn().mockResolvedValue({
      primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
      accounts: { 'jmap-account': {} },
    }),
    getMailboxes: vi.fn().mockResolvedValue([{ id: 'inbox-1', role: 'inbox', name: 'Inbox' }]),
    request,
    uploadBlob,
  };
}

/**
 * Reads the email an import asked the server to create.
 *
 * Args:
 *   request: Recorded `request` mock of the JMAP client.
 *
 * Returns:
 *   The created email object of the single `Email/set` call.
 */
function createdEmail(request: ReturnType<typeof vi.fn>) {
  const [methodCalls] = request.mock.calls[0];
  const [method, args] = methodCalls[0];
  expect(method).toBe('Email/set');
  return args.create.message1 as Record<string, any>;
}

const MESSAGE = {
  from: { email: 'sender@example.test', name: 'Sender' },
  to: [{ email: 'recipient@example.test' }],
  subject: 'Imported',
  html: '<p>Hello</p>',
  date: new Date('2026-01-02T03:04:05.000Z'),
};

describe('StalwartJMAPProvider importMessage', () => {
  it('keeps attachments in the body structure instead of the forbidden attachments property', async () => {
    const client = importClient();

    await providerWithClient(client).importMessage('account-1', {
      ...MESSAGE,
      attachments: [{ filename: 'report.pdf', mime: 'application/pdf', data: Buffer.from('pdf') }],
    });

    const email = createdEmail(client.request);
    expect(email).not.toHaveProperty('attachments');
    expect(email.bodyStructure).toEqual({
      type: 'multipart/mixed',
      subParts: [
        { partId: 'body', type: 'text/html' },
        {
          blobId: 'blob-1',
          type: 'application/pdf',
          name: 'report.pdf',
          disposition: 'attachment',
        },
      ],
    });
  });

  it('creates the message without keywords, since a false value is not a keyword', async () => {
    const client = importClient();

    await providerWithClient(client).importMessage('account-1', MESSAGE);

    const email = createdEmail(client.request);
    expect(email.keywords).toEqual({});
    expect(email.bodyStructure).toEqual({ partId: 'body', type: 'text/html' });
    expect(email.receivedAt).toBe('2026-01-02T03:04:05.000Z');
  });
});
