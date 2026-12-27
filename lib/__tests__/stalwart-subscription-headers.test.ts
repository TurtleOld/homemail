/**
 * `List-Unsubscribe` headers as the Stalwart JMAP provider returns them.
 *
 * The subscription detector can only offer an unsubscribe link when
 * `Email/get` asked for the header; the provider is the only place that knows
 * which JMAP properties carry it.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  accounts: { 'jmap-account': {} },
};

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

describe('StalwartJMAPProvider getMessage unsubscribe headers', () => {
  it('requests and returns List-Unsubscribe headers', async () => {
    const getEmails = vi.fn().mockResolvedValue([
      {
        id: 'message-1',
        from: [{ email: 'news@example.test' }],
        to: [{ email: 'member@example.test' }],
        subject: 'Weekly',
        receivedAt: '2026-10-01T10:00:00Z',
        'header:List-Unsubscribe': ' <https://example.test/unsubscribe?id=1>\r\n ',
        'header:List-Unsubscribe-Post': ' List-Unsubscribe=One-Click\r\n',
      },
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails,
    });

    const message = await provider.getMessage('account-1', 'message-1');

    const requestedProperties: string[] = getEmails.mock.calls[0][1].properties;
    expect(requestedProperties).toEqual(
      expect.arrayContaining([
        'header:List-Unsubscribe',
        'header:List-Unsubscribe-Post',
      ])
    );
    expect(requestedProperties.some((prop) => prop.includes(':asText'))).toBe(false);
    expect(message?.headers).toEqual({
      'list-unsubscribe': '<https://example.test/unsubscribe?id=1>',
      'list-unsubscribe-post': 'List-Unsubscribe=One-Click',
    });
  });

  it('omits the headers object for a message without them', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([
        {
          id: 'message-2',
          from: [{ email: 'friend@example.test' }],
          to: [{ email: 'member@example.test' }],
          subject: 'Hello',
          receivedAt: '2026-10-01T10:00:00Z',
        },
      ]),
    });

    const message = await provider.getMessage('account-1', 'message-2');

    expect(message?.headers).toBeUndefined();
  });
});
