import { describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { SendUnknownError } from '@/providers/mail-provider';

function providerWithClient(client: unknown) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  vi.spyOn(provider, 'getAccount').mockResolvedValue({
    id: 'account-1',
    email: 'user@example.test',
    displayName: 'user',
  });
  return provider;
}

const SUBMISSION_SESSION = {
  apiUrl: 'https://stalwart.example.test/jmap',
  downloadUrl: 'https://stalwart.example.test/jmap/download/{accountId}/{blobId}/{name}',
  uploadUrl: 'https://stalwart.example.test/jmap/upload/{accountId}/',
  capabilities: {
    'urn:ietf:params:jmap:mail': {},
    'urn:ietf:params:jmap:submission': {},
  },
  accounts: {
    'account-1': {
      id: 'account-1',
      accountCapabilities: {
        'urn:ietf:params:jmap:mail': {},
        'urn:ietf:params:jmap:submission': {},
      },
    },
  },
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'account-1' },
};

function sendClient(createAndSendEmail: ReturnType<typeof vi.fn>) {
  return {
    getSession: vi.fn().mockResolvedValue({
      primaryAccounts: { mail: 'account-1' },
      accounts: { 'account-1': {} },
    }),
    getMailboxes: vi.fn().mockResolvedValue([
      { id: 'drafts-1', role: 'drafts' },
      { id: 'sent-1', role: 'sent' },
    ]),
    createAndSendEmail,
  };
}

describe('StalwartJMAPProvider sendMessage', () => {
  it('sends a draft with threading headers through the combined create-and-submit batch', async () => {
    const createAndSendEmail = vi.fn().mockResolvedValue('email-1');
    const provider = providerWithClient(sendClient(createAndSendEmail));

    await provider.sendMessage('account-1', {
      to: ['recipient@example.test'],
      subject: 'Re: Subject',
      html: '<p>Reply</p>',
      inReplyTo: 'original@example.test',
      references: ['root@example.test', 'original@example.test'],
    });

    expect(createAndSendEmail).toHaveBeenCalledOnce();
    expect(createAndSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        sentMailboxId: 'sent-1',
        email: expect.objectContaining({
          mailboxIds: { 'drafts-1': true },
          keywords: { $draft: true },
          inReplyTo: ['original@example.test'],
          references: ['root@example.test', 'original@example.test'],
        }),
      })
    );
  });

  it('reports when the email was sent but could not be moved to Sent', async () => {
    const createAndSendEmail = vi.fn(async (params: { onSentFolderMoveFailed?: () => void }) => {
      params.onSentFolderMoveFailed?.();
      return 'email-1';
    });
    const provider = providerWithClient(sendClient(createAndSendEmail));

    await expect(
      provider.sendMessage('account-1', {
        to: ['recipient@example.test'],
        subject: 'Subject',
        html: '<p>Hello</p>',
      })
    ).resolves.toEqual({ messageId: 'email-1', sentFolderMoveFailed: true });
  });

  it('sends inline images as related parts with their content ids', async () => {
    const createAndSendEmail = vi.fn().mockResolvedValue('email-1');
    const uploadBlob = vi
      .fn()
      .mockImplementation(async (_data: Buffer, _account: string, mime: string) =>
        mime === 'image/png' ? 'blob-logo' : 'blob-report'
      );
    const provider = providerWithClient({ ...sendClient(createAndSendEmail), uploadBlob });

    await provider.sendMessage('account-1', {
      to: ['recipient@example.test'],
      subject: 'Inline image',
      html: '<p><img src="cid:logo@homemail"></p>',
      attachments: [
        {
          filename: 'logo.png',
          mime: 'image/png',
          data: Buffer.from('png-bytes'),
          disposition: 'inline',
          contentId: 'logo@homemail',
        },
        {
          filename: 'report.pdf',
          mime: 'application/pdf',
          data: Buffer.from('pdf-bytes'),
        },
      ],
    });

    const sent = createAndSendEmail.mock.calls[0]![0] as { email: Record<string, any> };
    expect(sent.email.bodyStructure).toEqual({
      type: 'multipart/mixed',
      subParts: [
        {
          type: 'multipart/alternative',
          subParts: [
            { partId: 'plain', type: 'text/plain' },
            {
              type: 'multipart/related',
              subParts: [
                { partId: 'html', type: 'text/html' },
                {
                  blobId: 'blob-logo',
                  type: 'image/png',
                  name: 'logo.png',
                  disposition: 'inline',
                  cid: 'logo@homemail',
                },
              ],
            },
          ],
        },
        {
          blobId: 'blob-report',
          type: 'application/pdf',
          name: 'report.pdf',
          disposition: 'attachment',
        },
      ],
    });
  });

  it('sends inline images inside the HTML branch of the alternative body', async () => {
    const createAndSendEmail = vi.fn().mockResolvedValue('email-1');
    const uploadBlob = vi.fn().mockResolvedValue('blob-logo');
    const provider = providerWithClient({ ...sendClient(createAndSendEmail), uploadBlob });

    await provider.sendMessage('account-1', {
      to: ['recipient@example.test'],
      subject: 'Inline image',
      html: '<p><img src="cid:logo@homemail"></p>',
      attachments: [
        {
          filename: 'logo.png',
          mime: 'image/png',
          data: Buffer.from('png-bytes'),
          disposition: 'inline',
          contentId: 'logo@homemail',
        },
      ],
    });

    const sent = createAndSendEmail.mock.calls[0]![0] as { email: Record<string, any> };
    expect(sent.email.bodyStructure).toEqual({
      type: 'multipart/alternative',
      subParts: [
        { partId: 'plain', type: 'text/plain' },
        {
          type: 'multipart/related',
          subParts: [
            { partId: 'html', type: 'text/html' },
            {
              blobId: 'blob-logo',
              type: 'image/png',
              name: 'logo.png',
              disposition: 'inline',
              cid: 'logo@homemail',
            },
          ],
        },
      ],
    });
  });

  it('propagates a rejected submission from the combined batch', async () => {
    const createAndSendEmail = vi
      .fn()
      .mockRejectedValue(new Error('EmailSubmission/set notCreated: forbiddenFrom: not allowed'));
    const provider = providerWithClient(sendClient(createAndSendEmail));

    await expect(
      provider.sendMessage('account-1', {
        to: ['recipient@example.test'],
        subject: 'Subject',
        html: '<p>Hello</p>',
      })
    ).rejects.toThrow(/forbiddenFrom/);

    const sent = createAndSendEmail.mock.calls[0]![0];
    expect(sent.email.keywords).toEqual({ $draft: true });
    expect(sent.sentMailboxId).toBe('sent-1');
  });
});

describe('StalwartJMAPProvider sendMessage result', () => {
  it('returns the message and the created submission id when the Sent move succeeds', async () => {
    const createAndSendEmail = vi.fn(
      async (params: { onSubmissionCreated?: (id: string) => void }) => {
        params.onSubmissionCreated?.('submission-1');
        return 'email-1';
      },
    );
    const provider = providerWithClient(sendClient(createAndSendEmail));

    await expect(
      provider.sendMessage('account-1', {
        to: ['recipient@example.test'],
        subject: 'Subject',
        html: '<p>Hello</p>',
      })
    ).resolves.toEqual({ messageId: 'email-1', submissionId: 'submission-1' });
  });
});

describe('JMAPClient sendEmail', () => {
  it('picks the identity matching the sender address and moves the email to Sent on success', async () => {
    const client = new JMAPClient(
      'https://stalwart.example.test',
      'token',
      'account-1'
    );
    vi.spyOn(client, 'getSession').mockResolvedValue(SUBMISSION_SESSION as never);
    vi.spyOn(client, 'getIdentities').mockResolvedValue([
      { id: 'identity-alias', email: 'alias@example.test' },
      { id: 'identity-main', email: 'user@example.test' },
    ]);
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['EmailSubmission/set', { created: { submission1: { id: 'submission-1' } } }, '0'],
      ],
    });

    await client.sendEmail('email-1', 'account-1', undefined, {
      fromEmail: 'user@example.test',
      sentMailboxId: 'sent-1',
    });

    const [methodCalls] = requestWithUsing.mock.calls[0];
    const [method, args] = methodCalls[0];
    expect(method).toBe('EmailSubmission/set');
    expect(args.create.submission1.identityId).toBe('identity-main');
    expect(args.onSuccessUpdateEmail).toEqual({
      '#submission1': {
        mailboxIds: { 'sent-1': true },
        keywords: { $seen: true },
      },
    });
  });

  it('rethrows a credential rejection from sendEmail without wrapping it in SendUnknownError', async () => {
    const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue(SUBMISSION_SESSION as never);
    vi.spyOn(client, 'getIdentities').mockResolvedValue([
      { id: 'identity-main', email: 'user@example.test' },
    ]);
    const rejection = Object.assign(new Error('JMAP request failed: 401'), { status: 401 });
    vi.spyOn(client, 'requestWithUsing').mockRejectedValue(rejection);

    const failure = await client
      .sendEmail('email-1', 'account-1', 'identity-main')
      .catch((caught: unknown) => caught);

    expect(failure).toBe(rejection);
    expect(failure).not.toBeInstanceOf(SendUnknownError);
  });

  it('rethrows a credential rejection from createAndSendEmail without wrapping it in SendUnknownError', async () => {
    const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue(SUBMISSION_SESSION as never);
    const rejection = Object.assign(new Error('JMAP request failed: 403'), { status: 403 });
    vi.spyOn(client, 'requestWithUsing').mockRejectedValue(rejection);

    const failure = await client
      .createAndSendEmail({
        accountId: 'account-1',
        identityId: 'identity-main',
        email: { to: [{ email: 'recipient@example.test' }] },
      })
      .catch((caught: unknown) => caught);

    expect(failure).toBe(rejection);
    expect(failure).not.toBeInstanceOf(SendUnknownError);
  });

  it('treats malformed JSON mentioning Unauthorized as an unknown send outcome', async () => {
    const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue(SUBMISSION_SESSION as never);
    vi.spyOn(client, 'getIdentities').mockResolvedValue([
      { id: 'identity-main', email: 'user@example.test' },
    ]);
    const fetchMock = vi.fn(
      async () =>
        new Response('Unauthorized', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    try {
      const failure = await client
        .sendEmail('email-1', 'account-1', 'identity-main')
        .catch((caught: unknown) => caught);

      expect(failure).toBeInstanceOf(SendUnknownError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses to submit from an address the account has no identity for', async () => {
    const client = new JMAPClient(
      'https://stalwart.example.test',
      'token',
      'account-1'
    );
    vi.spyOn(client, 'getSession').mockResolvedValue(SUBMISSION_SESSION as never);
    vi.spyOn(client, 'getIdentities').mockResolvedValue([
      { id: 'identity-main', email: 'user@example.test' },
    ]);
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing');

    await expect(
      client.sendEmail('email-1', 'account-1', undefined, { fromEmail: 'other@example.test' })
    ).rejects.toThrow(/other@example\.test/);
    expect(requestWithUsing).not.toHaveBeenCalled();
  });
});
