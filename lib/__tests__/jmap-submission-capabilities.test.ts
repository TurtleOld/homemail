/**
 * Capabilities the client declares for identities and submissions.
 *
 * `Identity/get` and `EmailSubmission/set` only reach a Stalwart 0.16 server
 * that sees `urn:ietf:params:jmap:submission` in the request `using`, under the
 * mail account id the session reports.
 */

import { describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';

const SESSION = {
  apiUrl: 'https://stalwart.example.test/jmap/',
  downloadUrl: 'https://stalwart.example.test/jmap/download/{accountId}/{blobId}/{name}',
  uploadUrl: 'https://stalwart.example.test/jmap/upload/{accountId}/',
  accounts: {
    'shared-account': { id: 'shared-account', name: 'shared@example.test' },
    'main-account': { id: 'main-account', name: 'user@example.test' },
  },
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'main-account' },
  capabilities: {},
};

describe('JMAPClient getIdentities', () => {
  it('asks for identities of the primary account with the submission capability', async () => {
    const client = new JMAPClient('https://stalwart.example.test', '', 'token', '', 'bearer');
    vi.spyOn(client, 'getSession').mockResolvedValue(SESSION as never);
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        [
          'Identity/get',
          { accountId: 'main-account', list: [{ id: 'identity-1', email: 'user@example.test' }] },
          '0',
        ],
      ],
    });

    const identities = await client.getIdentities();

    expect(requestWithUsing).toHaveBeenCalledWith(
      [['Identity/get', { accountId: 'main-account' }, '0']],
      ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:submission']
    );
    expect(identities).toEqual([{ id: 'identity-1', email: 'user@example.test' }]);
  });
});

describe('JMAPClient sendEmail', () => {
  it('submits with the submission capability under the account it was given', async () => {
    const client = new JMAPClient('https://stalwart.example.test', '', 'token', '', 'bearer');
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue({
      methodResponses: [
        ['EmailSubmission/set', { created: { submission1: { id: 'submission-1' } } }, '0'],
      ],
    });

    await client.sendEmail('email-1', 'main-account', 'identity-1');

    const [methodCalls, using] = requestWithUsing.mock.calls[0]!;
    expect(methodCalls[0]![0]).toBe('EmailSubmission/set');
    expect(methodCalls[0]![1]).toMatchObject({ accountId: 'main-account' });
    expect(using).toEqual([
      'urn:ietf:params:jmap:core',
      'urn:ietf:params:jmap:mail',
      'urn:ietf:params:jmap:submission',
    ]);
  });
});
