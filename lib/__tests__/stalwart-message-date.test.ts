/**
 * The message date comes from the server-side receivedAt property.
 *
 * A sender controls the Date header, so the push catch-up filter must not be
 * able to mistake a spoofed header for the arrival time of the message.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  accounts: { 'jmap-account': {} },
};

function providerWithClient(client: unknown) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  return provider;
}

describe('StalwartJMAPProvider message date', () => {
  it('uses receivedAt instead of the client Date header', async () => {
    const getEmails = vi.fn().mockResolvedValue([
      {
        id: 'message-1',
        from: [{ email: 'sender@example.test' }],
        to: [{ email: 'member@example.test' }],
        subject: 'Spoofed date',
        receivedAt: '2026-10-01T10:00:00Z',
        'header:Date:asText': '2035-01-01T00:00:00Z',
      },
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails,
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.date).toEqual(new Date('2026-10-01T10:00:00Z'));
    const properties = getEmails.mock.calls[0][1].properties as string[];
    expect(properties).toContain('receivedAt');
    expect(properties).not.toContain('header:Date:asText');
  });
});
