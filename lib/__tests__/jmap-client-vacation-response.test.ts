/**
 * Native VacationResponse support through JMAP.
 *
 * The auto-reply singleton is read and updated with the vacationresponse
 * capability declared by both the session and the selected account.
 */

import { describe, expect, it, vi } from 'vitest';
import { JMAPClient, UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-client';

const VACATION_CAPABILITY = 'urn:ietf:params:jmap:vacationresponse';

const SESSION = {
  apiUrl: 'https://stalwart.example.test/jmap/',
  accounts: {
    'account-1': {
      id: 'account-1',
      name: 'user@example.test',
      accountCapabilities: { [VACATION_CAPABILITY]: {} },
    },
  },
  primaryAccounts: { mail: 'account-1' },
  capabilities: { [VACATION_CAPABILITY]: {} },
};

function vacationClient(session: unknown = SESSION): JMAPClient {
  const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
  vi.spyOn(client, 'getSession').mockResolvedValue(session as never);
  return client;
}

describe('JMAPClient getVacationResponse', () => {
  it('reads the singleton with the vacationresponse capability', async () => {
    const client = vacationClient();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'VacationResponse/get',
          {
            accountId: 'account-1',
            state: 'state-1',
            list: [
              {
                id: 'singleton',
                isEnabled: true,
                fromDate: '2026-12-20T00:00:00Z',
                toDate: '2026-12-31T23:59:00Z',
                subject: 'On vacation',
                textBody: 'I will reply later',
                htmlBody: null,
              },
            ],
            notFound: [],
          },
          '0',
        ],
      ],
    });

    const response = await client.getVacationResponse('account-1');

    expect(requestWithUsing).toHaveBeenCalledWith(
      [['VacationResponse/get', { accountId: 'account-1', ids: null }, '0']],
      ['urn:ietf:params:jmap:core', VACATION_CAPABILITY]
    );
    expect(response).toEqual({
      id: 'singleton',
      state: 'state-1',
      isEnabled: true,
      fromDate: '2026-12-20T00:00:00Z',
      toDate: '2026-12-31T23:59:00Z',
      subject: 'On vacation',
      textBody: 'I will reply later',
      htmlBody: null,
    });
  });

  it('returns a disabled singleton when the server returns an empty list', async () => {
    const client = vacationClient();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['VacationResponse/get', { accountId: 'account-1', state: 's', list: [] }, '0'],
      ],
    });

    await expect(client.getVacationResponse('account-1')).resolves.toEqual({
      id: 'singleton',
      state: 's',
      isEnabled: false,
      fromDate: null,
      toDate: null,
      subject: null,
      textBody: null,
      htmlBody: null,
    });
  });

  it('refuses the request when the account lacks the vacationresponse capability', async () => {
    const client = vacationClient({
      ...SESSION,
      accounts: {
        'account-1': {
          id: 'account-1',
          accountCapabilities: {},
        },
      },
    });
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing');

    await expect(client.getVacationResponse('account-1')).rejects.toBeInstanceOf(
      UnsupportedCapabilityError
    );
    expect(requestWithUsing).not.toHaveBeenCalled();
  });
});

describe('JMAPClient setVacationResponse', () => {
  it('updates only the supplied properties of the singleton', async () => {
    const client = vacationClient();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [['VacationResponse/set', { updated: { singleton: null } }, '0']],
    });

    await client.setVacationResponse('account-1', {
      isEnabled: true,
      subject: 'Away',
      textBody: 'Back soon',
      fromDate: '2026-12-20T00:00:00Z',
      toDate: null,
    });

    expect(requestWithUsing).toHaveBeenCalledWith(
      [
        [
          'VacationResponse/set',
          {
            accountId: 'account-1',
            update: {
              singleton: {
                isEnabled: true,
                subject: 'Away',
                textBody: 'Back soon',
                fromDate: '2026-12-20T00:00:00Z',
                toDate: null,
              },
            },
          },
          '0',
        ],
      ],
      ['urn:ietf:params:jmap:core', VACATION_CAPABILITY]
    );
  });

  it('reports a rejected singleton update', async () => {
    const client = vacationClient();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'VacationResponse/set',
          {
            notUpdated: {
              singleton: { type: 'invalidProperties', description: 'Bad date' },
            },
          },
          '0',
        ],
      ],
    });

    await expect(
      client.setVacationResponse('account-1', { fromDate: '2026-12-20T00:00:00Z' })
    ).rejects.toThrow(/invalidProperties/);
  });

  it('passes ifInState for the Sieve script collection when provided', async () => {
    const client = vacationClient();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [['VacationResponse/set', { updated: { singleton: null } }, '0']],
    });

    await client.setVacationResponse(
      'account-1',
      { isEnabled: true, subject: 'Away' },
      { ifInState: 'sieve-state-1' }
    );

    expect(requestWithUsing).toHaveBeenCalledWith(
      [
        [
          'VacationResponse/set',
          {
            accountId: 'account-1',
            ifInState: 'sieve-state-1',
            update: { singleton: { isEnabled: true, subject: 'Away' } },
          },
          '0',
        ],
      ],
      ['urn:ietf:params:jmap:core', VACATION_CAPABILITY]
    );
  });

  it('raises a state mismatch error when the method response reports it', async () => {
    const client = vacationClient();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'error',
          { type: 'stateMismatch', description: 'Sieve script state changed' },
          '0',
        ],
      ],
    });

    await expect(
      client.setVacationResponse(
        'account-1',
        { isEnabled: true },
        { ifInState: 'sieve-state-1' }
      )
    ).rejects.toMatchObject({ name: 'SieveStateMismatchError' });
  });

  it('raises a state mismatch error when the singleton update reports it', async () => {
    const client = vacationClient();
    vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'VacationResponse/set',
          {
            notUpdated: {
              singleton: { type: 'stateMismatch', description: 'Sieve script state changed' },
            },
          },
          '0',
        ],
      ],
    });

    await expect(
      client.setVacationResponse(
        'account-1',
        { isEnabled: true },
        { ifInState: 'sieve-state-1' }
      )
    ).rejects.toMatchObject({ name: 'SieveStateMismatchError' });
  });

  it('does not send a request when there is nothing to change', async () => {
    const client = vacationClient();
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing');

    await client.setVacationResponse('account-1', {});

    expect(requestWithUsing).not.toHaveBeenCalled();
  });
});
