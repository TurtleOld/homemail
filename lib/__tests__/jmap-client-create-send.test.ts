import { describe, expect, it, vi } from 'vitest';
import { JMAPClient, UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-client';
import { SendRejectedError, SendUnknownError } from '@/providers/mail-provider';
import { logger } from '@/lib/logger';

const SUBMISSION = 'urn:ietf:params:jmap:submission';
const MAIL = 'urn:ietf:params:jmap:mail';

const SESSION = {
  apiUrl: 'https://stalwart.example.test/jmap',
  downloadUrl: 'https://stalwart.example.test/jmap/download/{accountId}/{blobId}/{name}',
  uploadUrl: 'https://stalwart.example.test/jmap/upload/{accountId}/',
  capabilities: { [MAIL]: {}, [SUBMISSION]: {} },
  accounts: {
    'account-1': {
      id: 'account-1',
      name: 'user@example.test',
      accountCapabilities: { [MAIL]: {}, [SUBMISSION]: {} },
    },
  },
  primaryAccounts: { [MAIL]: 'account-1' },
};

function clientWithIdentity() {
  const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
  vi.spyOn(client, 'getSession').mockResolvedValue(SESSION as never);
  vi.spyOn(client, 'getIdentities').mockResolvedValue([
    { id: 'identity-main', email: 'user@example.test' },
  ]);
  return client;
}

describe('JMAPClient createAndSendEmail', () => {
  it('creates the draft and submits it in one JMAP batch via a creation reference', async () => {
    const client = clientWithIdentity();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        ['EmailSubmission/set', { created: { submission1: { id: 'submission-1' } } }, '1'],
      ],
    });

    const result = await client.createAndSendEmail({
      accountId: 'account-1',
      fromEmail: 'user@example.test',
      sentMailboxId: 'sent-1',
      email: {
        mailboxIds: { 'drafts-1': true },
        keywords: { $draft: true },
        subject: 'Hello',
      },
    });

    expect(result).toBe('email-1');
    expect(requestWithUsing).toHaveBeenCalledOnce();
    const [methodCalls, using] = requestWithUsing.mock.calls[0]!;
    expect(using).toEqual([
      'urn:ietf:params:jmap:core',
      'urn:ietf:params:jmap:mail',
      'urn:ietf:params:jmap:submission',
    ]);
    expect(methodCalls).toEqual([
      [
        'Email/set',
        {
          accountId: 'account-1',
          create: {
            message1: {
              mailboxIds: { 'drafts-1': true },
              keywords: { $draft: true },
              subject: 'Hello',
            },
          },
        },
        '0',
      ],
      [
        'EmailSubmission/set',
        {
          accountId: 'account-1',
          create: {
            submission1: {
              emailId: '#message1',
              identityId: 'identity-main',
              envelope: null,
            },
          },
          onSuccessUpdateEmail: {
            '#submission1': {
              mailboxIds: { 'sent-1': true },
              keywords: { $seen: true },
            },
          },
        },
        '1',
      ],
    ]);
  });

  it('reports the Email/set notCreated error without trying to destroy a draft', async () => {
    const client = clientWithIdentity();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'Email/set',
          {
            notCreated: {
              message1: { type: 'invalidProperties', description: 'Invalid body structure' },
            },
          },
          '0',
        ],
        ['error', { type: 'invalidArguments', description: 'invalid email reference' }, '1'],
      ],
    });
    const destroyEmails = vi.spyOn(client, 'destroyEmails').mockResolvedValue(undefined);

    const error = await client
      .createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        sentMailboxId: 'sent-1',
        email: { subject: 'Hello' },
      })
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('notCreated');
    expect((error as Error).message).toContain('invalidProperties');
    expect((error as Error).message).toContain('Invalid body structure');
    expect(destroyEmails).not.toHaveBeenCalled();
  });

  it('destroys the created draft when the submission is rejected', async () => {
    const client = clientWithIdentity();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        [
          'EmailSubmission/set',
          {
            notCreated: {
              submission1: { type: 'forbiddenFrom', description: 'Not allowed to send as user' },
            },
          },
          '1',
        ],
      ],
    });
    const destroyEmails = vi.spyOn(client, 'destroyEmails').mockResolvedValue(undefined);

    const error = await client
      .createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        sentMailboxId: 'sent-1',
        email: { subject: 'Hello' },
      })
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(SendRejectedError);
    expect(error).not.toBeInstanceOf(SendUnknownError);
    expect((error as Error).message).toContain('forbiddenFrom');
    expect(destroyEmails).toHaveBeenCalledWith(['email-1'], 'account-1');
  });

  it('keeps the created draft when the submission fails with serverFail', async () => {
    const client = clientWithIdentity();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        [
          'EmailSubmission/set',
          {
            notCreated: {
              submission1: {
                type: 'serverFail',
                description: 'validation failed while saving the submission',
              },
            },
          },
          '1',
        ],
      ],
    });
    const destroyEmails = vi.spyOn(client, 'destroyEmails').mockResolvedValue(undefined);

    const error = await client
      .createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        sentMailboxId: 'sent-1',
        email: { subject: 'Hello' },
      })
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(SendUnknownError);
    expect((error as Error).message).toContain('validation failed');
    expect(destroyEmails).not.toHaveBeenCalled();
  });

  it('keeps the created draft on an unknown submission method error', async () => {
    const client = clientWithIdentity();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        [
          'error',
          { type: 'serverFail', description: 'unexpected storage failure' },
          '1',
        ],
      ],
    });
    const destroyEmails = vi.spyOn(client, 'destroyEmails').mockResolvedValue(undefined);

    await expect(
      client.createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        sentMailboxId: 'sent-1',
        email: { subject: 'Hello' },
      })
    ).rejects.toBeInstanceOf(SendUnknownError);
    expect(destroyEmails).not.toHaveBeenCalled();
  });

  it('keeps the created draft on requestTooLarge instead of discarding it', async () => {
    const client = clientWithIdentity();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        [
          'EmailSubmission/set',
          {
            notCreated: {
              submission1: { type: 'requestTooLarge', description: 'request too large' },
            },
          },
          '1',
        ],
      ],
    });
    const destroyEmails = vi.spyOn(client, 'destroyEmails').mockResolvedValue(undefined);

    await expect(
      client.createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        email: { subject: 'Hello' },
      })
    ).rejects.toBeInstanceOf(SendUnknownError);
    expect(destroyEmails).not.toHaveBeenCalled();
  });

  it('retries only the Sent move when the successful submission cannot update the email', async () => {
    const client = clientWithIdentity();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        ['EmailSubmission/set', { created: { submission1: { id: 'submission-1' } } }, '1'],
        [
          'Email/set',
          {
            notUpdated: {
              'email-1': { type: 'forbidden', description: 'cannot move to sent' },
            },
          },
          '1',
        ],
      ],
    });
    const setEmailFlags = vi.spyOn(client, 'setEmailFlags').mockResolvedValue(undefined);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const result = await client.createAndSendEmail({
      accountId: 'account-1',
      fromEmail: 'user@example.test',
      sentMailboxId: 'sent-1',
      email: { mailboxIds: { 'drafts-1': true }, keywords: { $draft: true } },
    });

    expect(result).toBe('email-1');
    expect(requestWithUsing).toHaveBeenCalledOnce();
    expect(setEmailFlags).toHaveBeenCalledWith('email-1', {
      accountId: 'account-1',
      mailboxIds: { 'sent-1': true },
      keywords: { $seen: true },
    });
    expect(warn).toHaveBeenCalled();
  });

  it('clears the draft flag when the Sent move retry also fails', async () => {
    const client = clientWithIdentity();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        ['EmailSubmission/set', { created: { submission1: { id: 'submission-1' } } }, '1'],
        [
          'Email/set',
          {
            notUpdated: {
              'email-1': { type: 'forbidden', description: 'cannot move to sent' },
            },
          },
          '1',
        ],
      ],
    });
    const setEmailFlags = vi
      .spyOn(client, 'setEmailFlags')
      .mockRejectedValueOnce(new Error('Email update failed'))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const onSentFolderMoveFailed = vi.fn();

    await expect(
      client.createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        sentMailboxId: 'sent-1',
        email: { mailboxIds: { 'drafts-1': true }, keywords: { $draft: true } },
        onSentFolderMoveFailed,
      })
    ).resolves.toBe('email-1');
    expect(setEmailFlags).toHaveBeenNthCalledWith(2, 'email-1', {
      accountId: 'account-1',
      'keywords/$draft': null,
      'keywords/$seen': true,
    });
    expect(onSentFolderMoveFailed).toHaveBeenCalledOnce();
    expect(errorLog).toHaveBeenCalled();
  });

  it('still returns the submitted id when clearing the draft flag fails too', async () => {
    const client = clientWithIdentity();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        ['EmailSubmission/set', { created: { submission1: { id: 'submission-1' } } }, '1'],
        [
          'Email/set',
          {
            notUpdated: {
              'email-1': { type: 'forbidden', description: 'cannot move to sent' },
            },
          },
          '1',
        ],
      ],
    });
    vi.spyOn(client, 'setEmailFlags').mockRejectedValue(new Error('Email update failed'));
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'error').mockImplementation(() => {});

    await expect(
      client.createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        sentMailboxId: 'sent-1',
        email: { mailboxIds: { 'drafts-1': true }, keywords: { $draft: true } },
      })
    ).resolves.toBe('email-1');
  });

  it('treats a dropped connection as an unknown delivery result', async () => {
    const client = clientWithIdentity();
    vi.spyOn(client, 'requestWithUsing').mockRejectedValue(new Error('socket hang up'));
    const destroyEmails = vi.spyOn(client, 'destroyEmails').mockResolvedValue(undefined);

    await expect(
      client.createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        email: { subject: 'Hello' },
      })
    ).rejects.toBeInstanceOf(SendUnknownError);
    expect(destroyEmails).not.toHaveBeenCalled();
  });

  it('refuses to create or submit when the account lacks the submission capability', async () => {
    const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue({
      ...SESSION,
      accounts: {
        'account-1': { id: 'account-1', accountCapabilities: { [MAIL]: {} } },
      },
    } as never);
    const getIdentities = vi.spyOn(client, 'getIdentities');
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing');

    await expect(
      client.createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        email: { subject: 'Hello' },
      })
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(getIdentities).not.toHaveBeenCalled();
    expect(requestWithUsing).not.toHaveBeenCalled();
  });
});

describe('JMAPClient sendEmail', () => {
  it('retries the Sent move when the implicit Email/set update fails', async () => {
    const client = clientWithIdentity();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['EmailSubmission/set', { created: { submission1: { id: 'submission-1' } } }, '0'],
        [
          'Email/set',
          {
            notUpdated: {
              'email-1': { type: 'forbidden', description: 'cannot move to sent' },
            },
          },
          '0',
        ],
      ],
    });
    const setEmailFlags = vi.spyOn(client, 'setEmailFlags').mockResolvedValue(undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(
      client.sendEmail('email-1', 'account-1', 'identity-main', { sentMailboxId: 'sent-1' })
    ).resolves.toBe('submission-1');
    expect(setEmailFlags).toHaveBeenCalledWith('email-1', {
      accountId: 'account-1',
      mailboxIds: { 'sent-1': true },
      keywords: { $seen: true },
    });
  });

  it('clears the draft flag and reports a failed Sent move retry', async () => {
    const client = clientWithIdentity();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['EmailSubmission/set', { created: { submission1: { id: 'submission-1' } } }, '0'],
        [
          'Email/set',
          {
            notUpdated: {
              'email-1': { type: 'forbidden', description: 'cannot move to sent' },
            },
          },
          '0',
        ],
      ],
    });
    const setEmailFlags = vi
      .spyOn(client, 'setEmailFlags')
      .mockRejectedValueOnce(new Error('Email update failed'))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    const onSentFolderMoveFailed = vi.fn();

    await expect(
      client.sendEmail('email-1', 'account-1', 'identity-main', {
        sentMailboxId: 'sent-1',
        onSentFolderMoveFailed,
      })
    ).resolves.toBe('submission-1');
    expect(onSentFolderMoveFailed).toHaveBeenCalledOnce();
    expect(setEmailFlags).toHaveBeenNthCalledWith(2, 'email-1', {
      accountId: 'account-1',
      'keywords/$draft': null,
      'keywords/$seen': true,
    });
  });
});
