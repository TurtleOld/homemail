/**
 * Message detail size mapping.
 *
 * Auto-sort size rules evaluate the detail of a message loaded for its cc or
 * body, so the size already requested by Email/get has to reach the detail.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'jmap-account' },
  accounts: { 'jmap-account': {} },
};

describe('StalwartJMAPProvider message detail size', () => {
  it('carries the size returned by Email/get into the message detail', async () => {
    const provider = new StalwartJMAPProvider();
    (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
      .fn()
      .mockResolvedValue({
        getSession: vi.fn().mockResolvedValue(SESSION),
        getEmails: vi.fn().mockResolvedValue([
          {
            id: 'message-1',
            threadId: 'thread-1',
            mailboxIds: { 'mailbox-inbox': true },
            keywords: {},
            from: [{ email: 'sender@example.test' }],
            to: [{ email: 'me@example.test' }],
            subject: 'Size subject',
            receivedAt: '2026-07-18T10:00:00Z',
            size: 4096,
          },
        ]),
      });

    const detail = await provider.getMessage('account-1', 'message-1');

    expect(detail?.size).toBe(4096);
  });
});
