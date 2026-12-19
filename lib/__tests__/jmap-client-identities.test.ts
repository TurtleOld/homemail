/**
 * Identity/set behaviour of the JMAP client.
 *
 * Updating an identity cannot change its address, and the server may reject
 * individual creates, updates or destroys without failing the whole method
 * response, so the client has to send only mutable fields and report every
 * rejection to its caller.
 */

import { describe, expect, it, vi } from 'vitest';
import { JMAPClient, UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-client';

const SESSION_WITH_SUBMISSION = {
  apiUrl: 'https://stalwart.example.test/jmap',
  capabilities: {
    'urn:ietf:params:jmap:core': {},
    'urn:ietf:params:jmap:submission': {},
  },
  accounts: {
    'account-1': {
      id: 'account-1',
      accountCapabilities: {
        'urn:ietf:params:jmap:core': {},
        'urn:ietf:params:jmap:submission': {},
      },
    },
  },
  primaryAccounts: { mail: 'account-1' },
};

/**
 * Builds a client whose identity lookup and request are controlled by the test.
 *
 * Args:
 *   identities: Identities the server currently holds.
 *   response: Response of the Identity/set method call.
 *
 * Returns:
 *   The client and its request spy.
 */
function clientWithIdentities(
  identities: Array<{ id: string; email: string; name?: string; mayDelete?: boolean }>,
  response: Record<string, unknown> = {
    methodResponses: [['Identity/set', { created: {}, updated: {} }, '0']],
  }
) {
  const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
  vi.spyOn(client, 'getSession').mockResolvedValue(SESSION_WITH_SUBMISSION as never);
  vi.spyOn(client, 'getIdentities').mockResolvedValue(identities);
  const requestWithUsing = vi.spyOn(client, 'requestWithUsing').mockResolvedValue(response as never);
  return { client, requestWithUsing };
}

/**
 * Reads the Identity/set arguments of the recorded request.
 *
 * Args:
 *   requestWithUsing: Spy that recorded the JMAP request.
 *
 * Returns:
 *   The arguments object sent to Identity/set.
 */
function setArguments(requestWithUsing: ReturnType<typeof vi.spyOn>) {
  const methodCalls = requestWithUsing.mock.calls[0]![0] as Array<[string, Record<string, any>, string]>;
  expect(methodCalls[0]![0]).toBe('Identity/set');
  return methodCalls[0]![1];
}

describe('JMAPClient setIdentities', () => {
  it('updates an existing identity without the immutable email field', async () => {
    const { client, requestWithUsing } = clientWithIdentities([
      { id: 'identity-1', email: 'user@example.test', name: 'Old' },
    ]);

    await client.setIdentities(
      [{ email: 'user@example.test', name: 'New' }],
      'account-1'
    );

    const args = setArguments(requestWithUsing);
    expect(args.create).toBeUndefined();
    expect(args.update).toEqual({ 'identity-1': { name: 'New' } });
    expect(args.update['identity-1']).not.toHaveProperty('email');
  });

  it('creates an identity for a new address and destroys the removed one', async () => {
    const { client, requestWithUsing } = clientWithIdentities([
      { id: 'identity-old', email: 'old@example.test' },
      { id: 'identity-main', email: 'user@example.test' },
    ]);

    await client.setIdentities(
      [{ email: 'user@example.test' }, { email: 'new@example.test', name: 'New' }],
      'account-1',
      { previousEmails: ['old@example.test'] }
    );

    const args = setArguments(requestWithUsing);
    expect(args.destroy).toEqual(['identity-old']);
    expect(Object.values(args.create)).toEqual([{ email: 'new@example.test', name: 'New' }]);
  });

  it('does not destroy an identity the app did not manage before', async () => {
    const { client, requestWithUsing } = clientWithIdentities([
      { id: 'identity-server', email: 'server@example.test' },
      { id: 'identity-main', email: 'user@example.test' },
    ]);

    const result = await client.setIdentities(
      [{ email: 'user@example.test' }],
      'account-1',
      { previousEmails: [] }
    );

    expect(result.destroyed).toEqual([]);
    expect(requestWithUsing).not.toHaveBeenCalled();
  });

  it('keeps the primary identity even when the previous alias list named it', async () => {
    const { client, requestWithUsing } = clientWithIdentities([
      { id: 'identity-primary', email: 'user@example.test', mayDelete: false },
      { id: 'identity-old', email: 'old@example.test' },
    ]);

    await client.setIdentities([], 'account-1', {
      previousEmails: ['user@example.test', 'old@example.test'],
      protectedEmails: ['user@example.test'],
    });

    const args = setArguments(requestWithUsing);
    expect(args.destroy).toEqual(['identity-old']);
  });

  it('refuses to destroy the protected primary address even without mayDelete', async () => {
    const { client, requestWithUsing } = clientWithIdentities([
      { id: 'identity-primary', email: 'user@example.test' },
      { id: 'identity-old', email: 'old@example.test' },
    ]);

    await client.setIdentities([], 'account-1', {
      previousEmails: ['user@example.test', 'old@example.test'],
      protectedEmails: ['user@example.test'],
    });

    const args = setArguments(requestWithUsing);
    expect(args.destroy).toEqual(['identity-old']);
  });

  it('reports an identity that the server refused to create', async () => {
    const { client } = clientWithIdentities([], {
      methodResponses: [
        [
          'Identity/set',
          { notCreated: { temp: { type: 'invalidProperties', description: 'email taken' } } },
          '0',
        ],
      ],
    });

    await expect(
      client.setIdentities([{ email: 'new@example.test' }], 'account-1')
    ).rejects.toThrow(/notCreated|rejected|invalidProperties/);
  });

  it('reports an identity that the server refused to update', async () => {
    const { client } = clientWithIdentities([{ id: 'identity-1', email: 'user@example.test' }], {
      methodResponses: [
        [
          'Identity/set',
          { notUpdated: { 'identity-1': { type: 'forbidden', description: 'denied' } } },
          '0',
        ],
      ],
    });

    await expect(
      client.setIdentities([{ email: 'user@example.test', name: 'Name' }], 'account-1')
    ).rejects.toThrow(/notUpdated|rejected|forbidden/);
  });

  it('reports an identity that the server refused to destroy', async () => {
    const { client } = clientWithIdentities([{ id: 'identity-old', email: 'old@example.test' }], {
      methodResponses: [
        [
          'Identity/set',
          { notDestroyed: { 'identity-old': { type: 'forbidden', description: 'denied' } } },
          '0',
        ],
      ],
    });

    await expect(
      client.setIdentities([], 'account-1', { previousEmails: ['old@example.test'] })
    ).rejects.toThrow(/notDestroyed|rejected|forbidden/);
  });

  it('does not send an update for an identity whose name did not change', async () => {
    const { client, requestWithUsing } = clientWithIdentities([
      { id: 'identity-1', email: 'user@example.test', name: 'Same' },
    ]);

    const result = await client.setIdentities(
      [{ email: 'user@example.test', name: 'Same' }],
      'account-1'
    );

    expect(result).toEqual({ created: {}, updated: {}, destroyed: [] });
    expect(requestWithUsing).not.toHaveBeenCalled();
  });

  it('refuses to write identities when the account lacks the submission capability', async () => {
    const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue({
      ...SESSION_WITH_SUBMISSION,
      capabilities: { 'urn:ietf:params:jmap:core': {} },
      accounts: {
        'account-1': {
          id: 'account-1',
          accountCapabilities: { 'urn:ietf:params:jmap:core': {} },
        },
      },
    } as never);
    const getIdentities = vi.spyOn(client, 'getIdentities');
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing');

    await expect(
      client.setIdentities([{ email: 'new@example.test' }], 'account-1')
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(getIdentities).not.toHaveBeenCalled();
    expect(requestWithUsing).not.toHaveBeenCalled();
  });
});
