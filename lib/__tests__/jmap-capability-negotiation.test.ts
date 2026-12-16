/**
 * Capability negotiation of the JMAP client and provider.
 *
 * Limits and optional extensions come from the session and the selected
 * account's accountCapabilities, so batching follows the server limits and
 * extensions the server lacks are never called.
 */

import { describe, expect, it, vi } from 'vitest';
import { JMAPClient, UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-client';
import {
  checkDelayedSubmission,
  resolveJmapCapabilities,
} from '@/providers/stalwart-jmap/jmap-capabilities';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';
const SIEVE = 'urn:ietf:params:jmap:sieve';
const VACATION = 'urn:ietf:params:jmap:vacationresponse';
const QUOTA = 'urn:ietf:params:jmap:quota';

function sessionWith(overrides: Record<string, unknown> = {}) {
  return {
    apiUrl: 'https://mail.example.test/jmap',
    downloadUrl: 'https://mail.example.test/jmap/download/{accountId}/{blobId}/{name}',
    uploadUrl: 'https://mail.example.test/jmap/upload/{accountId}/',
    primaryAccounts: { [MAIL]: 'account-1' },
    capabilities: {
      [CORE]: { maxObjectsInGet: 4, maxObjectsInSet: 3 },
      [MAIL]: {},
    },
    accounts: {
      'account-1': {
        accountCapabilities: {
          [CORE]: {},
          [MAIL]: {},
        },
      },
    },
    ...overrides,
  };
}

describe('session capability negotiation', () => {
  it('reads maxObjectsInGet and maxObjectsInSet from the session core capability', () => {
    const capabilities = resolveJmapCapabilities(sessionWith(), 'account-1');

    expect(capabilities.core.maxObjectsInGet).toBe(4);
    expect(capabilities.core.maxObjectsInSet).toBe(3);
    expect(capabilities.mail).toBe(true);
    expect(capabilities.sieve).toBe(false);
    expect(capabilities.vacationResponse).toBe(false);
    expect(capabilities.quota).toBe(false);
  });

  it('accepts core limits reported at the top level as coreLimits', () => {
    const session = sessionWith({
      capabilities: { [CORE]: {}, [MAIL]: {} },
      coreLimits: { maxObjectsInGet: 7, maxObjectsInSet: 5 },
    });

    const capabilities = resolveJmapCapabilities(session, 'account-1');

    expect(capabilities.core.maxObjectsInGet).toBe(7);
    expect(capabilities.core.maxObjectsInSet).toBe(5);
  });

  it('reports optional extensions only when the session and account grant them', () => {
    const session = sessionWith({
      capabilities: {
        [CORE]: {},
        [MAIL]: {},
        [SIEVE]: { implementation: 'test' },
        [VACATION]: {},
        [QUOTA]: {},
      },
      accounts: {
        'account-1': {
          accountCapabilities: {
            [MAIL]: {},
            [SIEVE]: { maxSizeScriptName: 512 },
            [VACATION]: {},
            [QUOTA]: {},
          },
        },
      },
    });

    const capabilities = resolveJmapCapabilities(session, 'account-1');

    expect(capabilities.sieve).toBe(true);
    expect(capabilities.vacationResponse).toBe(true);
    expect(capabilities.quota).toBe(true);

    const missingFromAccount = resolveJmapCapabilities(
      {
        ...session,
        accounts: { 'account-1': { accountCapabilities: { [MAIL]: {} } } },
      },
      'account-1'
    );
    expect(missingFromAccount.sieve).toBe(false);
    expect(missingFromAccount.vacationResponse).toBe(false);
    expect(missingFromAccount.quota).toBe(false);
  });
});

describe('submission capabilities and delayed sending', () => {
  it('reads FUTURERELEASE and maxDelayedSend from the selected account', () => {
    const session = sessionWith({
      capabilities: { [CORE]: {}, [MAIL]: {}, [SUBMISSION]: {} },
      accounts: {
        'account-1': {
          accountCapabilities: {
            [MAIL]: {},
            [SUBMISSION]: {
              maxDelayedSend: 3600,
              submissionExtensions: { FUTURERELEASE: ['RET'] },
            },
          },
        },
        'shared-account': {
          accountCapabilities: {
            [MAIL]: {},
            [SUBMISSION]: {
              maxDelayedSend: 60,
              submissionExtensions: {},
            },
          },
        },
      },
    });

    const capabilities = resolveJmapCapabilities(session, 'account-1');

    expect(capabilities.submission.supported).toBe(true);
    expect(capabilities.submission.maxDelayedSend).toBe(3600);
    expect(capabilities.submission.futureRelease).toBe(true);
    expect(capabilities.submission.submissionExtensions.FUTURERELEASE).toEqual(['RET']);
    expect(checkDelayedSubmission(capabilities, 3600).supported).toBe(true);
    expect(checkDelayedSubmission(capabilities, 3601)).toMatchObject({
      supported: false,
      reason: 'delay-exceeds-maximum',
    });
  });

  it('rejects delayed sending when FUTURERELEASE is absent or maxDelayedSend is zero', () => {
    const noExtension = resolveJmapCapabilities(
      sessionWith({
        capabilities: { [CORE]: {}, [MAIL]: {}, [SUBMISSION]: {} },
        accounts: {
          'account-1': {
            accountCapabilities: {
              [MAIL]: {},
              [SUBMISSION]: { maxDelayedSend: 3600, submissionExtensions: {} },
            },
          },
        },
      }),
      'account-1'
    );
    expect(checkDelayedSubmission(noExtension, 60)).toMatchObject({
      supported: false,
      reason: 'future-release-unsupported',
    });

    const disabled = resolveJmapCapabilities(
      sessionWith({
        capabilities: { [CORE]: {}, [MAIL]: {}, [SUBMISSION]: {} },
        accounts: {
          'account-1': {
            accountCapabilities: {
              [MAIL]: {},
              [SUBMISSION]: {
                maxDelayedSend: 0,
                submissionExtensions: { FUTURERELEASE: [] },
              },
            },
          },
        },
      }),
      'account-1'
    );
    expect(checkDelayedSubmission(disabled, 1)).toMatchObject({
      supported: false,
      reason: 'delay-exceeds-maximum',
    });
  });

  it('exposes the selected account capabilities through the client and provider', async () => {
    const session = sessionWith({
      capabilities: { [CORE]: {}, [MAIL]: {}, [SUBMISSION]: {} },
      accounts: {
        'account-1': {
          accountCapabilities: {
            [MAIL]: {},
            [SUBMISSION]: {
              maxDelayedSend: 600,
              submissionExtensions: { FUTURERELEASE: [] },
            },
          },
        },
      },
    });
    const client = new JMAPClient('https://mail.example.test', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue(session as never);

    await expect(client.validateDelayedSubmission(120, 'account-1')).resolves.toEqual({
      supported: true,
      maxDelayedSend: 600,
    });
    await expect(client.validateDelayedSubmission(601, 'account-1')).resolves.toMatchObject({
      supported: false,
    });

    const provider = new StalwartJMAPProvider();
    (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
      .fn()
      .mockResolvedValue(client);
    await expect(provider.validateDelayedSubmission('account-1', 120)).resolves.toEqual({
      supported: true,
      maxDelayedSend: 600,
    });
  });
});

describe('optional extension degradation', () => {
  it('refuses Sieve calls when the session lacks the Sieve capability', async () => {
    const client = new JMAPClient('https://mail.example.test', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue(sessionWith() as never);
    const requestWithUsing = vi.spyOn(client, 'requestWithUsing');

    await expect(client.getSieveScriptsWithState('account-1')).rejects.toBeInstanceOf(
      UnsupportedCapabilityError
    );
    expect(requestWithUsing).not.toHaveBeenCalled();
  });

  it('refuses Sieve provider calls before asking the server for scripts', async () => {
    const getSieveScripts = vi.fn();
    const provider = new StalwartJMAPProvider();
    (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
      .fn()
      .mockResolvedValue({
        getSession: vi.fn().mockResolvedValue(sessionWith()),
        getSieveScripts,
      });

    await expect(provider.getSieveScripts('account-1')).rejects.toBeInstanceOf(
      UnsupportedCapabilityError
    );
    expect(getSieveScripts).not.toHaveBeenCalled();
  });
});

describe('negotiated mutation batches', () => {
  it('splits bulk updates and destroys by maxObjectsInSet', async () => {
    const bulkSetEmails = vi.fn().mockResolvedValue(undefined);
    const destroyEmails = vi.fn().mockResolvedValue(undefined);
    const provider = new StalwartJMAPProvider();
    (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
      .fn()
      .mockResolvedValue({
        getSession: vi.fn().mockResolvedValue(sessionWith()),
        getMailboxes: vi.fn().mockResolvedValue([]),
        bulkSetEmails,
        destroyEmails,
      });

    await provider.bulkUpdateMessages('account-1', {
      ids: ['message-1', 'message-2', 'message-3', 'message-4'],
      action: 'markRead',
    });

    expect(bulkSetEmails.mock.calls.map(([updates]) => Object.keys(updates))).toEqual([
      ['message-1', 'message-2', 'message-3'],
      ['message-4'],
    ]);

    await provider.bulkUpdateMessages('account-1', {
      ids: ['message-1', 'message-2', 'message-3', 'message-4'],
      action: 'delete',
    });

    expect(destroyEmails.mock.calls.map(([ids]) => ids)).toEqual([
      ['message-1', 'message-2', 'message-3'],
      ['message-4'],
    ]);
  });

  it('caps the message id page by the negotiated maxObjectsInGet', async () => {
    const queryEmails = vi.fn().mockResolvedValue({ ids: ['message-1'], position: 0, total: 1 });
    const provider = new StalwartJMAPProvider();
    (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
      .fn()
      .mockResolvedValue({
        getSession: vi.fn().mockResolvedValue(sessionWith()),
        queryEmails,
      });

    await provider.getMessageIds('account-1', 'inbox-1');

    expect(queryEmails.mock.calls[0]?.[1]).toMatchObject({ limit: 4 });
  });
});
