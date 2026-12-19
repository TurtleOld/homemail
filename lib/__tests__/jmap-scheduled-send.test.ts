import { describe, expect, it, vi } from 'vitest';
import { JMAPClient, MAX_SCHEDULED_SUBMISSION_PAGES } from '@/providers/stalwart-jmap/jmap-client';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { resolveJmapCapabilities } from '@/providers/stalwart-jmap/jmap-capabilities';
import { DelayedSendError, SendRejectedError, SendUnknownError } from '@/providers/mail-provider';

const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';

function session(overrides: {
  futureRelease?: boolean;
  maxDelayedSend?: number;
} = {}) {
  const submissionCapability: Record<string, unknown> = {
    maxDelayedSend: overrides.maxDelayedSend ?? 3600,
    submissionExtensions:
      overrides.futureRelease === false ? {} : { FUTURERELEASE: ['HOLDUNTIL', 'HOLDFOR'] },
  };
  return {
    apiUrl: 'https://stalwart.example.test/jmap',
    downloadUrl: 'https://stalwart.example.test/jmap/download/{accountId}/{blobId}/{name}',
    uploadUrl: 'https://stalwart.example.test/jmap/upload/{accountId}/',
    capabilities: { [MAIL]: {}, [SUBMISSION]: {} },
    accounts: {
      'account-1': {
        id: 'account-1',
        name: 'user@example.test',
        accountCapabilities: { [MAIL]: {}, [SUBMISSION]: submissionCapability },
      },
    },
    primaryAccounts: { [MAIL]: 'account-1' },
  };
}

function clientWithSession(overrides: { futureRelease?: boolean; maxDelayedSend?: number } = {}) {
  const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
  vi.spyOn(client, 'getSession').mockResolvedValue(session(overrides) as never);
  vi.spyOn(client, 'getIdentities').mockResolvedValue([
    { id: 'identity-main', email: 'user@example.test' },
  ]);
  return client;
}

describe('JMAPClient delayed submissions', () => {
  it('creates a held submission with HOLDUNTIL and an explicit envelope', async () => {
    const client = clientWithSession();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        ['EmailSubmission/set', { created: { submission1: { id: 'submission-1' } } }, '1'],
      ],
    });
    const onSubmissionCreated = vi.fn();
    const holdUntil = new Date(Date.now() + 120_000).toISOString();

    const emailId = await client.createAndSendEmail({
      accountId: 'account-1',
      fromEmail: 'user@example.test',
      sentMailboxId: 'sent-1',
      holdUntil,
      onSubmissionCreated,
      email: {
        mailboxIds: { 'drafts-1': true },
        keywords: { $draft: true },
        from: [{ email: 'user@example.test' }],
        to: [{ email: 'to@example.test' }],
        cc: [{ email: 'cc@example.test' }],
        bcc: [{ email: 'TO@example.test' }, { email: 'bcc@example.test' }],
      },
    });

    expect(emailId).toBe('email-1');
    expect(onSubmissionCreated).toHaveBeenCalledWith('submission-1');
    const submission = requestWithUsing.mock.calls[0]![0][1]![1].create.submission1;
    expect(submission.envelope).toEqual({
      mailFrom: {
        email: 'user@example.test',
        parameters: {
          HOLDUNTIL: holdUntil.replace(/\.\d{3}Z$/, 'Z'),
        },
      },
      rcptTo: [
        { email: 'to@example.test' },
        { email: 'cc@example.test' },
        { email: 'bcc@example.test' },
      ],
    });
    expect(submission.envelope.mailFrom.parameters.HOLDUNTIL).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
    );
  });

  it('passes HOLDFOR for an undo-send window', async () => {
    const client = clientWithSession();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        ['EmailSubmission/set', { created: { submission1: { id: 'submission-1' } } }, '1'],
      ],
    });

    await client.createAndSendEmail({
      accountId: 'account-1',
      fromEmail: 'user@example.test',
      holdForSeconds: 5,
      email: { to: [{ email: 'to@example.test' }] },
    });

    const submission = requestWithUsing.mock.calls[0]![0][1]![1].create.submission1;
    expect(submission.envelope.mailFrom.parameters).toEqual({ HOLDFOR: '5' });
  });

  it('refuses a held submission when FUTURERELEASE is absent and never calls the server', async () => {
    const client = clientWithSession({ futureRelease: false });
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing');
    const onSubmissionCreated = vi.fn();

    const error = await client
      .createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        holdUntil: new Date(Date.now() + 60_000).toISOString(),
        email: { to: [{ email: 'to@example.test' }] },
        onSubmissionCreated,
      })
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(DelayedSendError);
    expect((error as DelayedSendError).code).toBe('future-release-unsupported');
    expect(requestWithUsing).not.toHaveBeenCalled();
    expect(onSubmissionCreated).not.toHaveBeenCalled();
  });

  it('refuses a held submission beyond maxDelayedSend', async () => {
    const client = clientWithSession({ maxDelayedSend: 30 });
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing');

    const error = await client
      .createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        holdForSeconds: 60,
        email: { to: [{ email: 'to@example.test' }] },
      })
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(DelayedSendError);
    expect((error as DelayedSendError).code).toBe('delay-exceeds-maximum');
    expect((error as DelayedSendError).maxDelayedSend).toBe(30);
    expect(requestWithUsing).not.toHaveBeenCalled();
  });

  it('maps a submission method error about FUTURERELEASE to DelayedSendError', async () => {
    const client = clientWithSession();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        [
          'error',
          {
            type: 'forbidden',
            description: 'SMTP futureRelease is disabled for this server',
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
        holdForSeconds: 5,
        email: { to: [{ email: 'to@example.test' }] },
      })
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(DelayedSendError);
    expect((error as DelayedSendError).code).toBe('future-release-unsupported');
    expect(destroyEmails).toHaveBeenCalledWith(['email-1'], 'account-1');
  });

  it('maps a notCreated HOLDUNTIL rejection to DelayedSendError', async () => {
    const client = clientWithSession();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        [
          'EmailSubmission/set',
          {
            notCreated: {
              submission1: {
                type: 'invalidProperties',
                description: 'SMTP MAIL FROM parameter HOLDUNTIL is invalid',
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
        holdUntil: new Date(Date.now() + 60_000).toISOString(),
        email: { to: [{ email: 'to@example.test' }] },
      })
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(DelayedSendError);
    expect((error as DelayedSendError).code).toBe('future-release-unsupported');
    expect(destroyEmails).toHaveBeenCalledWith(['email-1'], 'account-1');
  });

  it('treats a transport error mentioning HOLDFOR as SendUnknownError', async () => {
    const client = clientWithSession();
    vi.spyOn(client, 'requestWithUsing').mockRejectedValue(
      new Error('JMAP request failed: 400 HOLDUNTIL is not supported'),
    );
    const destroyEmails = vi.spyOn(client, 'destroyEmails').mockResolvedValue(undefined);

    const error = await client
      .createAndSendEmail({
        accountId: 'account-1',
        fromEmail: 'user@example.test',
        holdForSeconds: 5,
        email: { to: [{ email: 'to@example.test' }] },
      })
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(SendUnknownError);
    expect(destroyEmails).not.toHaveBeenCalled();
  });

  it('treats serverFail mentioning HOLDFOR as SendUnknownError and keeps the draft', async () => {
    const client = clientWithSession();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        [
          'EmailSubmission/set',
          {
            notCreated: {
              submission1: {
                type: 'serverFail',
                description: 'validation failed while saving HOLDFOR submission',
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
        holdForSeconds: 5,
        email: { to: [{ email: 'to@example.test' }] },
      })
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(SendUnknownError);
    expect(error).not.toBeInstanceOf(DelayedSendError);
    expect(destroyEmails).not.toHaveBeenCalled();
  });

  it('treats a serverFail method error mentioning HOLDUNTIL as SendUnknownError', async () => {
    const client = clientWithSession();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['Email/set', { created: { message1: { id: 'email-1' } } }, '0'],
        [
          'error',
          {
            type: 'serverFail',
            description: 'HOLDUNTIL submission failed while saving',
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
        holdUntil: new Date(Date.now() + 60_000).toISOString(),
        email: { to: [{ email: 'to@example.test' }] },
      })
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(SendUnknownError);
    expect(destroyEmails).not.toHaveBeenCalled();
  });

  it('lists pending submissions by filtering get results and joins message metadata', async () => {
    const client = clientWithSession();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockImplementation(async (calls) => {
      const method = calls[0]![0];
      if (method === 'EmailSubmission/query') {
        return {
          methodResponses: [
            ['EmailSubmission/query', { ids: ['sub-final', 'sub-pending'] }, '0'],
          ],
        };
      }
      return {
        methodResponses: [
          [
            'EmailSubmission/get',
            {
              list: [
                {
                  id: 'sub-final',
                  emailId: 'email-final',
                  identityId: 'identity-main',
                  sendAt: '2026-12-01T10:00:00Z',
                  undoStatus: 'final',
                },
                {
                  id: 'sub-pending',
                  emailId: 'email-pending',
                  identityId: 'identity-main',
                  sendAt: '2026-12-02T10:00:00Z',
                  undoStatus: 'pending',
                },
              ],
            },
            '0',
          ],
        ],
      };
    });
    const getEmails = vi.spyOn(client, 'getEmails').mockResolvedValue([
      {
        id: 'email-pending',
        subject: 'Later',
        to: [{ email: 'to@example.test', name: 'To' }],
      } as never,
    ]);

    const items = await client.getScheduledSubmissions('account-1');

    expect(items).toEqual([
      {
        id: 'sub-pending',
        emailId: 'email-pending',
        identityId: 'identity-main',
        sendAt: '2026-12-02T10:00:00Z',
        undoStatus: 'pending',
        subject: 'Later',
        to: [{ email: 'to@example.test', name: 'To' }],
      },
    ]);
    const queryCalls = requestWithUsing.mock.calls[0]![0];
    expect(queryCalls[0]![1]).not.toHaveProperty('filter');
    expect(getEmails).toHaveBeenCalledWith(['email-pending'], expect.any(Object));
  });

  it('queries delayed submissions newest first and stops after the page limit', async () => {
    const client = clientWithSession();
    let queryCalls = 0;
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockImplementation(async (calls) => {
      const method = calls[0]![0];
      if (method === 'EmailSubmission/query') {
        queryCalls += 1;
        const position = (queryCalls - 1) * 100;
        return {
          methodResponses: [
            [
              'EmailSubmission/query',
              {
                ids: Array.from({ length: 100 }, (_, index) => `sub-${position + index}`),
                position,
                total: 100_000,
              },
              '0',
            ],
          ],
        };
      }
      return { methodResponses: [['EmailSubmission/get', { list: [] }, '0']] };
    });

    await expect(client.getScheduledSubmissions('account-1')).resolves.toEqual([]);

    expect(queryCalls).toBe(MAX_SCHEDULED_SUBMISSION_PAGES);
    const firstQueryArguments = requestWithUsing.mock.calls[0]![0][0]![1];
    expect(firstQueryArguments.sort).toEqual([{ property: 'sentAt', isAscending: false }]);
  });

  it('cancels a held submission and moves its message to Drafts in one request', async () => {
    const client = clientWithSession();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['EmailSubmission/set', { updated: { 'sub-1': null } }, '0'],
        ['Email/set', { updated: { 'email-1': null } }, '0'],
      ],
    });

    await client.cancelEmailSubmission('sub-1', 'account-1', {
      emailId: 'email-1',
      moveToMailboxId: 'drafts-1',
    });

    const [methodCalls] = requestWithUsing.mock.calls[0]!;
    expect(methodCalls).toHaveLength(1);
    expect(methodCalls[0]![0]).toBe('EmailSubmission/set');
    expect(methodCalls[0]![1]).toMatchObject({
      accountId: 'account-1',
      update: { 'sub-1': { undoStatus: 'canceled' } },
      onSuccessUpdateEmail: {
        'sub-1': {
          mailboxIds: { 'drafts-1': true },
          keywords: { $draft: true },
        },
      },
    });
  });

  it.each([true, false])(
    'retries a rejected move after canceling a submission (recovery succeeds: %s)',
    async (recoverySucceeds) => {
      const client = clientWithSession();
      vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
        methodResponses: [
          ['EmailSubmission/set', { updated: { 'sub-1': null } }, '0'],
          [
            'Email/set',
            { notUpdated: { 'email-1': { type: 'forbidden', description: 'mailbox locked' } } },
            '0',
          ],
        ],
      });
      const request = vi.spyOn(client, 'request').mockResolvedValue({
        methodResponses: [[
          'Email/set',
          recoverySucceeds
            ? { updated: { 'email-1': null } }
            : { notUpdated: { 'email-1': { type: 'forbidden' } } },
          '0',
        ]],
      });

      await expect(
        client.cancelEmailSubmission('sub-1', 'account-1', {
          emailId: 'email-1',
          moveToMailboxId: 'drafts-1',
        })
      ).rejects.toMatchObject({
        name: 'ScheduledSendRecoveryError',
        restoredToDrafts: recoverySucceeds,
      });
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0]?.[0]).toEqual([[
        'Email/set',
        {
          accountId: 'account-1',
          update: {
            'email-1': { mailboxIds: { 'drafts-1': true }, 'keywords/$draft': true },
          },
        },
        '0',
      ]]);
    }
  );

  it('reports a missing implicit Email/set response when canceling a submission', async () => {
    const client = clientWithSession();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [['EmailSubmission/set', { updated: { 'sub-1': null } }, '0']],
    });
    vi.spyOn(client, 'request').mockResolvedValue({
      methodResponses: [['Email/set', { updated: { 'email-1': null } }, '0']],
    });

    await expect(
      client.cancelEmailSubmission('sub-1', 'account-1', {
        emailId: 'email-1',
        moveToMailboxId: 'drafts-1',
      })
    ).rejects.toMatchObject({ restoredToDrafts: true });
  });

  it('reports cannotUnsend when the server refuses to cancel a submission', async () => {
    const client = clientWithSession();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'EmailSubmission/set',
          {
            notUpdated: {
              'sub-1': { type: 'cannotUnsend', description: 'Message left the queue' },
            },
          },
          '0',
        ],
      ],
    });

    const error = await client
      .cancelEmailSubmission('sub-1', 'account-1')
      .catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('CannotUnsendError');
    expect((error as Error).message).toContain('cannotUnsend');
  });
});

function providerWithClient(client: Record<string, unknown>) {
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

describe('StalwartJMAPProvider delayed sending', () => {
  it('returns the created submission id for a held send', async () => {
    const createAndSendEmail = vi.fn(async (params: { onSubmissionCreated?: (id: string) => void }) => {
      params.onSubmissionCreated?.('submission-9');
      return 'email-9';
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'account-1' },
        accounts: { 'account-1': {} },
      }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: 'drafts-1', role: 'drafts' },
        { id: 'sent-1', role: 'sent' },
      ]),
      createAndSendEmail,
    });
    const holdUntil = new Date(Date.now() + 60_000).toISOString();

    const result = await provider.sendMessage('account-1', {
      to: ['recipient@example.test'],
      subject: 'Later',
      html: '<p>Body</p>',
      holdUntil,
    });

    expect(result).toEqual({ messageId: 'email-9', submissionId: 'submission-9' });
    expect(createAndSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ holdUntil })
    );
  });

  it('returns the created submission id for a normal immediate send', async () => {
    const createAndSendEmail = vi.fn(async (params: { onSubmissionCreated?: (id: string) => void }) => {
      params.onSubmissionCreated?.('submission-7');
      return 'email-7';
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'account-1' },
        accounts: { 'account-1': {} },
      }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: 'drafts-1', role: 'drafts' },
        { id: 'sent-1', role: 'sent' },
      ]),
      createAndSendEmail,
    });

    const result = await provider.sendMessage('account-1', {
      to: ['recipient@example.test'],
      subject: 'Now',
      html: '<p>Body</p>',
    });

    expect(result).toEqual({ messageId: 'email-7', submissionId: 'submission-7' });
  });

  it('reports FUTURERELEASE availability from account capabilities', async () => {
    const provider = new StalwartJMAPProvider();
    vi.spyOn(provider, 'getCapabilities')
      .mockResolvedValueOnce(resolveJmapCapabilities(session(), 'account-1'))
      .mockResolvedValueOnce(
        resolveJmapCapabilities(session({ futureRelease: false }), 'account-1')
      )
      .mockResolvedValueOnce(
        resolveJmapCapabilities(session({ maxDelayedSend: 0 }), 'account-1')
      );

    await expect(provider.getDelayedSendCapability('account-1')).resolves.toEqual({
      supported: true,
      maxDelayedSend: 3600,
      futureRelease: true,
    });
    await expect(provider.getDelayedSendCapability('account-1')).resolves.toMatchObject({
      supported: false,
      reason: 'future-release-unsupported',
    });
    await expect(provider.getDelayedSendCapability('account-1')).resolves.toMatchObject({
      supported: false,
      reason: 'delay-exceeds-maximum',
    });
  });

  it('cancels the submission and moves its message back to Drafts', async () => {
    const client = {
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'account-1' },
        accounts: { 'account-1': {} },
      }),
      getMailboxes: vi.fn().mockResolvedValue([{ id: 'drafts-1', role: 'drafts' }]),
      getEmailSubmission: vi.fn().mockResolvedValue({
        id: 'sub-1',
        emailId: 'email-1',
        identityId: 'identity-main',
        sendAt: '2026-12-02T10:00:00Z',
        undoStatus: 'pending',
      }),
      cancelEmailSubmission: vi.fn().mockResolvedValue(undefined),
      setEmailFlags: vi.fn().mockResolvedValue(undefined),
    };
    const provider = providerWithClient(client);

    await provider.cancelScheduledSubmission('account-1', 'sub-1');

    expect(client.cancelEmailSubmission).toHaveBeenCalledWith('sub-1', 'account-1');
    expect(client.setEmailFlags).toHaveBeenCalledWith('email-1', {
      accountId: 'account-1',
      mailboxIds: { 'drafts-1': true },
      'keywords/$draft': true,
    });
  });

  it.each(['canceled', 'final'] as const)(
    'rejects canceling a %s submission without moving the message to Drafts',
    async (undoStatus) => {
      const setEmailFlags = vi.fn().mockResolvedValue(undefined);
      const cancelEmailSubmission = vi.fn().mockResolvedValue(undefined);
      const client = {
        getSession: vi.fn().mockResolvedValue({
          primaryAccounts: { mail: 'account-1' },
          accounts: { 'account-1': {} },
        }),
        getMailboxes: vi.fn().mockResolvedValue([{ id: 'drafts-1', role: 'drafts' }]),
        getEmailSubmission: vi.fn().mockResolvedValue({
          id: 'sub-1',
          emailId: 'email-1',
          identityId: 'identity-main',
          sendAt: '2026-12-02T10:00:00Z',
          undoStatus,
        }),
        cancelEmailSubmission,
        setEmailFlags,
      };
      const provider = providerWithClient(client);

      await expect(
        provider.cancelScheduledSubmission('account-1', 'sub-1')
      ).rejects.toMatchObject({ name: 'SubmissionConflictError' });
      expect(cancelEmailSubmission).not.toHaveBeenCalled();
      expect(setEmailFlags).not.toHaveBeenCalled();
    },
  );

  it('moves the message out of Sent atomically with the cancellation before resubmitting', async () => {
    const order: string[] = [];
    const client = {
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'account-1' },
        accounts: { 'account-1': {} },
      }),
      getEmailSubmission: vi.fn().mockResolvedValue({
        id: 'sub-1',
        emailId: 'email-1',
        identityId: 'identity-main',
        sendAt: '2026-12-02T10:00:00Z',
        undoStatus: 'pending',
      }),
      getMailboxes: vi.fn(async () => {
        order.push('mailboxes');
        return [
          { id: 'drafts-1', role: 'drafts' },
          { id: 'sent-1', role: 'sent' },
        ];
      }),
      cancelEmailSubmission: vi.fn(async () => {
        order.push('cancel');
      }),
      setEmailFlags: vi.fn(),
      sendEmail: vi.fn(async () => {
        order.push('send');
        return 'submission-2';
      }),
    };
    const provider = providerWithClient(client);

    await expect(provider.sendScheduledSubmissionNow('account-1', 'sub-1')).resolves.toBe(
      'email-1'
    );
    expect(order).toEqual(['mailboxes', 'cancel', 'send']);
    expect(client.cancelEmailSubmission).toHaveBeenCalledWith('sub-1', 'account-1', {
      emailId: 'email-1',
      moveToMailboxId: 'drafts-1',
    });
    expect(client.setEmailFlags).not.toHaveBeenCalled();
    expect(client.sendEmail).toHaveBeenCalledWith('email-1', 'account-1', 'identity-main', {
      sentMailboxId: 'sent-1',
    });
  });

  it('keeps the message in Drafts when the immediate submission result is unknown', async () => {
    const client = {
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'account-1' },
        accounts: { 'account-1': {} },
      }),
      getEmailSubmission: vi.fn().mockResolvedValue({
        id: 'sub-1',
        emailId: 'email-1',
        identityId: 'identity-main',
        sendAt: '2026-12-02T10:00:00Z',
        undoStatus: 'pending',
      }),
      cancelEmailSubmission: vi.fn().mockResolvedValue(undefined),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: 'drafts-1', role: 'drafts' },
        { id: 'sent-1', role: 'sent' },
      ]),
      sendEmail: vi.fn().mockRejectedValue(new SendUnknownError('connection reset')),
      setEmailFlags: vi.fn(),
    };
    const provider = providerWithClient(client);

    await expect(
      provider.sendScheduledSubmissionNow('account-1', 'sub-1')
    ).rejects.toBeInstanceOf(SendUnknownError);
    expect(client.cancelEmailSubmission).toHaveBeenCalledWith('sub-1', 'account-1', {
      emailId: 'email-1',
      moveToMailboxId: 'drafts-1',
    });
    expect(client.setEmailFlags).not.toHaveBeenCalled();
    expect(client.cancelEmailSubmission.mock.invocationCallOrder[0]).toBeLessThan(
      client.sendEmail.mock.invocationCallOrder[0]
    );
  });

  it('rejects send-now for a finalized submission without resubmitting', async () => {
    const client = {
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'account-1' },
        accounts: { 'account-1': {} },
      }),
      getEmailSubmission: vi.fn().mockResolvedValue({
        id: 'sub-1',
        emailId: 'email-1',
        identityId: 'identity-main',
        sendAt: '2026-12-02T10:00:00Z',
        undoStatus: 'final',
      }),
      cancelEmailSubmission: vi.fn(),
      sendEmail: vi.fn(),
    };
    const provider = providerWithClient(client);

    const error = await provider
      .sendScheduledSubmissionNow('account-1', 'sub-1')
      .catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('SubmissionConflictError');
    expect((error as Error).message).toContain('already been sent');
    expect(client.cancelEmailSubmission).not.toHaveBeenCalled();
    expect(client.sendEmail).not.toHaveBeenCalled();
  });

  it('rejects send-now for an already canceled submission without resubmitting', async () => {
    const client = {
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'account-1' },
        accounts: { 'account-1': {} },
      }),
      getEmailSubmission: vi.fn().mockResolvedValue({
        id: 'sub-1',
        emailId: 'email-1',
        identityId: 'identity-main',
        sendAt: '2026-12-02T10:00:00Z',
        undoStatus: 'canceled',
      }),
      cancelEmailSubmission: vi.fn(),
      sendEmail: vi.fn(),
    };
    const provider = providerWithClient(client);

    await expect(
      provider.sendScheduledSubmissionNow('account-1', 'sub-1')
    ).rejects.toMatchObject({ name: 'SubmissionConflictError' });
    expect(client.cancelEmailSubmission).not.toHaveBeenCalled();
    expect(client.sendEmail).not.toHaveBeenCalled();
  });

  it('keeps the message in Drafts when the immediate submission is rejected', async () => {
    const client = {
      getSession: vi.fn().mockResolvedValue({
        primaryAccounts: { mail: 'account-1' },
        accounts: { 'account-1': {} },
      }),
      getEmailSubmission: vi.fn().mockResolvedValue({
        id: 'sub-1',
        emailId: 'email-1',
        identityId: 'identity-main',
        sendAt: '2026-12-02T10:00:00Z',
        undoStatus: 'pending',
      }),
      cancelEmailSubmission: vi.fn().mockResolvedValue(undefined),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: 'drafts-1', role: 'drafts' },
        { id: 'sent-1', role: 'sent' },
      ]),
      sendEmail: vi.fn().mockRejectedValue(
        new SendRejectedError('Email submission rejected: forbiddenFrom', { code: 'forbiddenFrom' }),
      ),
      setEmailFlags: vi.fn(),
    };
    const provider = providerWithClient(client);

    await expect(
      provider.sendScheduledSubmissionNow('account-1', 'sub-1')
    ).rejects.toThrow('forbiddenFrom');
    expect(client.cancelEmailSubmission).toHaveBeenCalledWith('sub-1', 'account-1', {
      emailId: 'email-1',
      moveToMailboxId: 'drafts-1',
    });
    expect(client.setEmailFlags).not.toHaveBeenCalled();
  });

  it('moves to Drafts before resubmitting and does not restore again on serverFail', async () => {
    const sessionWithSubmission = {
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
    const jmapClient = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
    vi.spyOn(jmapClient, 'getSession').mockResolvedValue(sessionWithSubmission as never);
    vi.spyOn(jmapClient, 'getIdentities').mockResolvedValue([
      { id: 'identity-main', email: 'user@example.test' },
    ]);
    vi.spyOn(jmapClient, 'getEmailSubmission').mockResolvedValue({
      id: 'sub-1',
      emailId: 'email-1',
      identityId: 'identity-main',
      sendAt: '2026-12-02T10:00:00Z',
      undoStatus: 'pending',
    });
    vi.spyOn(jmapClient, 'getMailboxes').mockResolvedValue([
      { id: 'drafts-1', role: 'drafts' },
      { id: 'sent-1', role: 'sent' },
    ] as never);
    vi.spyOn(jmapClient, 'cancelEmailSubmission').mockResolvedValue(undefined);
    const setEmailFlags = vi.spyOn(jmapClient, 'setEmailFlags').mockResolvedValue(undefined);
    vi.spyOn(jmapClient, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'EmailSubmission/set',
          {
            notCreated: {
              submission1: {
                type: 'serverFail',
                description: 'validation failed while persisting the submission',
              },
            },
          },
          '0',
        ],
      ],
    } as never);
    const provider = providerWithClient(jmapClient as unknown as Record<string, unknown>);

    await expect(
      provider.sendScheduledSubmissionNow('account-1', 'sub-1')
    ).rejects.toBeInstanceOf(SendUnknownError);
    expect(jmapClient.cancelEmailSubmission).toHaveBeenCalledWith('sub-1', 'account-1', {
      emailId: 'email-1',
      moveToMailboxId: 'drafts-1',
    });
    expect(setEmailFlags).not.toHaveBeenCalled();
  });
})
