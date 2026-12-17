/**
 * Mailbox quota over the JMAP Quota capability.
 *
 * RFC 9425 exposes Quota/get only when the server and the account grant
 * `urn:ietf:params:jmap:quota`; without it HomeMail must report no quota
 * instead of failing the mailbox view.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JMAPClient, UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-client';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));

import { GET as getMailboxQuotaRoute } from '@/app/api/mail/quota/route';

const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const QUOTA = 'urn:ietf:params:jmap:quota';
const ACCOUNT_ID = 'account-1';

function session(quotaSupported: boolean) {
  return {
    apiUrl: 'http://stalwart:8080/jmap',
    primaryAccounts: { [MAIL]: ACCOUNT_ID },
    capabilities: {
      [CORE]: {},
      [MAIL]: {},
      ...(quotaSupported ? { [QUOTA]: {} } : {}),
    },
    accounts: {
      [ACCOUNT_ID]: {
        accountCapabilities: {
          [MAIL]: {},
          ...(quotaSupported ? { [QUOTA]: {} } : {}),
        },
      },
    },
  };
}

function providerWithClient(client: unknown) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  return provider;
}

describe('JMAPClient.getQuotas', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('requests Quota/get with the quota capability in using', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        using: string[];
        methodCalls: Array<[string, Record<string, unknown>, string]>;
      };
      expect(body.using).toContain(QUOTA);
      expect(body.using).toContain(MAIL);
      expect(body.methodCalls).toEqual([
        ['Quota/get', { accountId: ACCOUNT_ID, ids: null }, '0'],
      ]);
      return new Response(
        JSON.stringify({
          methodResponses: [
            [
              'Quota/get',
              {
                accountId: ACCOUNT_ID,
                state: 'q1',
                list: [
                  {
                    id: 'quota-1',
                    resourceType: 'octets',
                    used: 400,
                    hardLimit: 1000,
                    scope: 'account',
                    name: 'account',
                    types: ['Mail'],
                  },
                ],
                notFound: [],
              },
              '0',
            ],
          ],
        }),
        { status: 200 }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new JMAPClient('http://stalwart:8080', 'token', ACCOUNT_ID);
    vi.spyOn(client, 'getSession').mockResolvedValue(session(true) as never);

    const quotas = await client.getQuotas(ACCOUNT_ID);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(quotas).toEqual([
      {
        id: 'quota-1',
        resourceType: 'octets',
        used: 400,
        hardLimit: 1000,
        scope: 'account',
        name: 'account',
        types: ['Mail'],
      },
    ]);
  });

  it('refuses to call the quota endpoint without the capability', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const client = new JMAPClient('http://stalwart:8080', 'token', ACCOUNT_ID);
    vi.spyOn(client, 'getSession').mockResolvedValue(session(false) as never);

    await expect(client.getQuotas(ACCOUNT_ID)).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('StalwartJMAPProvider.getMailboxQuota', () => {
  it('returns the selected mailbox quota when the capability is granted', async () => {
    const getQuotas = vi.fn().mockResolvedValue([
      {
        id: 'quota-1',
        resourceType: 'octets',
        used: 400,
        hardLimit: 1000,
        scope: 'account',
        name: 'account',
        types: ['Mail'],
      },
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(session(true)),
      getQuotas,
    });

    await expect(provider.getMailboxQuota(ACCOUNT_ID)).resolves.toEqual({
      used: 400,
      hardLimit: 1000,
    });
    expect(getQuotas).toHaveBeenCalledWith(ACCOUNT_ID);
  });

  it('returns null without calling Quota/get when the capability is missing', async () => {
    const getQuotas = vi.fn();
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(session(false)),
      getQuotas,
    });

    await expect(provider.getMailboxQuota(ACCOUNT_ID)).resolves.toBeNull();
    expect(getQuotas).not.toHaveBeenCalled();
  });
});

describe('mailbox quota route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: ACCOUNT_ID });
    mocks.getMailProviderForAccount.mockReturnValue({
      getMailboxQuota: vi.fn().mockResolvedValue({ used: 400, hardLimit: 1000 }),
    });
  });

  it('answers the provider quota as JSON', async () => {
    const response = await getMailboxQuotaRoute();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ used: 400, hardLimit: 1000 });
  });

  it('answers null when the account has no quota capability', async () => {
    mocks.getMailProviderForAccount.mockReturnValue({
      getMailboxQuota: vi.fn().mockResolvedValue(null),
    });

    const response = await getMailboxQuotaRoute();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toBeNull();
  });
});
