/**
 * Importing a message into a mailbox through the Stalwart JMAP provider.
 *
 * RFC 8621 (section 4.8) `Email/import` stores the raw RFC 822 source as a
 * blob, so signatures, MIME parts and thread headers reach the server exactly
 * as they were in the imported file.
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
 *   A client mock serving one inbox and recording the `Email/import` request.
 */
function importClient(uploadBlob = vi.fn().mockResolvedValue('blob-1')) {
  const request = vi.fn().mockResolvedValue({
    methodResponses: [['Email/import', { created: { message1: { id: 'email-1' } } }, '0']],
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

const RAW_EML = [
  'From: Sender <sender@example.test>',
  'To: recipient@example.test',
  'Date: Fri, 02 Jan 2026 03:04:05 +0000',
  'Message-ID: <imported@example.test>',
  'In-Reply-To: <parent@example.test>',
  'References: <root@example.test> <parent@example.test>',
  'DKIM-Signature: v=1; a=rsa-sha256; d=example.test; s=mail; b=abc123',
  'Subject: =?UTF-8?B?0J/RgNC40LLQtdGC?=',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Hello',
].join('\r\n');

describe('StalwartJMAPProvider importMessage', () => {
  it('imports the original RFC 822 source through Email/import', async () => {
    const uploadBlob = vi.fn().mockResolvedValue('blob-raw');
    const client = importClient(uploadBlob);

    const messageId = await providerWithClient(client).importMessage('account-1', {
      emlContent: RAW_EML,
      folderId: 'inbox',
      date: new Date('2026-01-02T03:04:05.000Z'),
    });

    expect(messageId).toBe('email-1');
    expect(uploadBlob).toHaveBeenCalledWith(
      Buffer.from(RAW_EML, 'utf8'),
      'jmap-account',
      'message/rfc822'
    );

    const [methodCalls] = client.request.mock.calls[0] as [
      Array<[string, Record<string, any>, string]>,
    ];
    expect(methodCalls[0]![0]).toBe('Email/import');
    expect(methodCalls[0]![1]).toEqual({
      accountId: 'jmap-account',
      emails: {
        message1: {
          blobId: 'blob-raw',
          mailboxIds: { 'inbox-1': true },
          keywords: {},
          receivedAt: '2026-01-02T03:04:05.000Z',
        },
      },
    });
  });

  it('preserves the raw thread and DKIM headers instead of rebuilding the message', async () => {
    const uploadBlob = vi.fn().mockResolvedValue('blob-raw');
    const client = importClient(uploadBlob);

    await providerWithClient(client).importMessage('account-1', {
      emlContent: RAW_EML,
      folderId: 'inbox',
    });

    const uploaded = uploadBlob.mock.calls[0]![0] as Buffer;
    expect(uploaded.toString('utf8')).toBe(RAW_EML);
    expect(uploaded.toString('utf8')).toContain('DKIM-Signature:');
    expect(uploaded.toString('utf8')).toContain('Message-ID: <imported@example.test>');
    expect(uploaded.toString('utf8')).toContain('In-Reply-To: <parent@example.test>');
    expect(uploaded.toString('utf8')).toContain(
      'References: <root@example.test> <parent@example.test>'
    );
  });

  it('resolves the spam role to the junk mailbox', async () => {
    const client = importClient();
    client.getMailboxes.mockResolvedValue([
      { id: 'inbox-1', role: 'inbox', name: 'Inbox' },
      { id: 'junk-1', role: 'junk', name: 'Junk' },
    ]);

    await providerWithClient(client).importMessage('account-1', {
      emlContent: RAW_EML,
      folderId: 'spam',
    });

    const [methodCalls] = client.request.mock.calls[0] as [
      Array<[string, Record<string, any>, string]>,
    ];
    expect(methodCalls[0]![1].emails.message1.mailboxIds).toEqual({ 'junk-1': true });
  });

  it('reports the server refusal from Email/import', async () => {
    const client = importClient();
    client.request.mockResolvedValue({
      methodResponses: [
        [
          'Email/import',
          { notCreated: { message1: { type: 'invalidEmail', description: 'bad MIME' } } },
          '0',
        ],
      ],
    });

    await expect(
      providerWithClient(client).importMessage('account-1', {
        emlContent: RAW_EML,
        folderId: 'inbox',
      })
    ).rejects.toThrow(/bad MIME|notCreated|failed/i);
  });
  it('uploads raw EML bytes unchanged, including 8-bit content', async () => {
    const uploadBlob = vi.fn().mockResolvedValue('blob-raw');
    const client = importClient(uploadBlob);
    const raw = Buffer.from([
      0x46, 0x72, 0x6f, 0x6d, 0x3a, 0x20, 0x61, 0x40, 0x62, 0x2e, 0x74, 0x65, 0x73,
      0x74, 0x0d, 0x0a, 0x0d, 0x0a, 0xe9, 0xff, 0x00, 0x80,
    ]);

    await providerWithClient(client).importMessage('account-1', {
      emlContent: raw,
      folderId: 'inbox',
    });

    const uploaded = uploadBlob.mock.calls[0]![0] as Buffer;
    expect(Buffer.isBuffer(uploaded)).toBe(true);
    expect(uploaded.equals(raw)).toBe(true);
    expect(uploaded.equals(Buffer.from(raw.toString('utf8'), 'utf8'))).toBe(false);
  });
});
