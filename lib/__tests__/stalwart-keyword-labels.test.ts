import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'jmap-account' },
  accounts: { 'jmap-account': {} },
};

function providerWithClient(client: Record<string, unknown>) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  return provider;
}

function email(id: string, keywords: Record<string, boolean> = {}) {
  return {
    id,
    threadId: 'thread-1',
    mailboxIds: { inbox: true },
    keywords,
    size: 42,
    receivedAt: '2026-12-17T10:00:00Z',
    from: [{ email: 'sender@example.test' }],
    to: [{ email: 'recipient@example.test' }],
    subject: 'Subject',
    bodyStructure: { type: 'text/plain' },
    bodyValues: { '1': { value: 'Body text' } },
    textBody: [{ partId: '1', type: 'text/plain' }],
  };
}

describe('StalwartJMAPProvider native label keywords', () => {
  it('keeps message keywords in listings, details, and threads', async () => {
    const listEmails = vi.fn().mockResolvedValue({
      ids: ['message-1'],
      position: 0,
      total: 1,
      emails: [email('message-1', { $label_work: true, $seen: true })],
    });
    const getEmails = vi.fn().mockResolvedValue([
      email('message-1', { $label_work: true, $seen: true }),
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      listEmails,
      getEmails,
      getThreadEmailIds: vi.fn().mockResolvedValue(['message-1']),
    });

    const listing = await provider.getMessages('account-1', 'inbox-1', {});
    const detail = await provider.getMessage('account-1', 'message-1');
    const thread = await provider.getThread('account-1', 'thread-1');

    expect(listing.messages[0]?.keywords).toEqual({ $label_work: true, $seen: true });
    expect(detail?.keywords).toEqual({ $label_work: true, $seen: true });
    expect(thread?.messages[0]?.keywords).toEqual({ $label_work: true, $seen: true });
  });

  it('patches added and removed label keywords atomically', async () => {
    const setEmailFlags = vi.fn().mockResolvedValue(undefined);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      setEmailFlags,
    });

    await provider.updateMessageKeywords('account-1', 'message-1', {
      add: ['$label_work'],
      remove: ['$label_old'],
    });

    expect(setEmailFlags).toHaveBeenCalledTimes(1);
    expect(setEmailFlags).toHaveBeenCalledWith('message-1', {
      accountId: 'jmap-account',
      'keywords/$label_old': null,
      'keywords/$label_work': true,
    });
  });

  it('batches keyword patches of several messages in one Email/set call', async () => {
    const bulkSetEmails = vi.fn().mockResolvedValue(undefined);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      bulkSetEmails,
    });

    await provider.updateMessagesKeywords('account-1', {
      'message-1': { add: ['$label_work'], remove: ['$label_old'] },
      'message-2': { $seen: true },
      'message-3': {},
    });

    expect(bulkSetEmails).toHaveBeenCalledTimes(1);
    expect(bulkSetEmails).toHaveBeenCalledWith(
      {
        'message-1': { 'keywords/$label_old': null, 'keywords/$label_work': true },
        'message-2': { 'keywords/$seen': true },
      },
      'jmap-account',
    );
  });

  it('accepts a direct keyword patch map for idempotent removal', async () => {
    const setEmailFlags = vi.fn().mockResolvedValue(undefined);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      setEmailFlags,
    });

    await provider.updateMessageKeywords('account-1', 'message-1', { $label_work: null });

    expect(setEmailFlags).toHaveBeenCalledWith('message-1', {
      accountId: 'jmap-account',
      'keywords/$label_work': null,
    });
  });

  it('writes null instead of false when removing a keyword through a direct patch', async () => {
    const setEmailFlags = vi.fn().mockResolvedValue(undefined);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      setEmailFlags,
    });

    await provider.updateMessageKeywords('account-1', 'message-1', { $label_work: false });

    expect(setEmailFlags).toHaveBeenCalledWith('message-1', {
      accountId: 'jmap-account',
      'keywords/$label_work': null,
    });
  });

  it('still reports other keyword removal failures', async () => {
    const queryEmails = vi.fn().mockResolvedValue({
      ids: ['message-1'],
      position: 0,
      total: 1,
    });
    const bulkSetEmails = vi.fn().mockRejectedValue(
      Object.assign(new Error('JMAP email set error: message-1 forbidden'), {
        notUpdated: { 'message-1': { type: 'forbidden' } },
      })
    );
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      queryEmails,
      bulkSetEmails,
    });

    await expect(
      provider.removeKeywordFromMessages('account-1', '$label_work')
    ).rejects.toThrow(/forbidden/i);
  });

  it('removes a deleted label keyword from every message that carries it', async () => {
    const queryEmails = vi
      .fn()
      .mockResolvedValueOnce({ ids: ['message-1', 'message-2'], position: 0, total: 3 })
      .mockResolvedValueOnce({ ids: ['message-3'], position: 2, total: 3 });
    const bulkSetEmails = vi.fn().mockResolvedValue(undefined);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      queryEmails,
      bulkSetEmails,
    });

    await provider.removeKeywordFromMessages('account-1', '$label_work');

    expect(queryEmails).toHaveBeenCalledWith(
      '',
      expect.objectContaining({
        accountId: 'jmap-account',
        filter: { hasKeyword: '$label_work' },
      }),
    );
    expect(queryEmails).toHaveBeenCalledTimes(2);
    expect(bulkSetEmails).toHaveBeenCalledWith(
      {
        'message-1': { 'keywords/$label_work': null },
        'message-2': { 'keywords/$label_work': null },
        'message-3': { 'keywords/$label_work': null },
      },
      'jmap-account',
      { ignoreNotFound: true },
    );
  });

  it('lists all message ids carrying a keyword across pages', async () => {
    const queryEmails = vi
      .fn()
      .mockResolvedValueOnce({ ids: ['message-1', 'message-2'], position: 0, total: 3 })
      .mockResolvedValueOnce({ ids: ['message-3'], position: 2, total: 3 });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      queryEmails,
    });

    await expect(provider.getMessageIdsByKeyword('account-1', '$label_work')).resolves.toEqual([
      'message-1',
      'message-2',
      'message-3',
    ]);
    expect(queryEmails).toHaveBeenNthCalledWith(
      1,
      '',
      expect.objectContaining({
        accountId: 'jmap-account',
        filter: { hasKeyword: '$label_work' },
      }),
    );
    expect(queryEmails).toHaveBeenCalledTimes(2);
  });

  it('counts messages with a keyword through Email/query hasKeyword total', async () => {
    const queryEmails = vi
      .fn()
      .mockResolvedValue({ ids: ['message-1'], position: 0, total: 7 });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      queryEmails,
    });

    await expect(provider.getKeywordMessageCount('account-1', '$label_work')).resolves.toBe(7);
    expect(queryEmails).toHaveBeenCalledWith(
      '',
      expect.objectContaining({
        accountId: 'jmap-account',
        limit: 1,
        filter: { hasKeyword: '$label_work' },
        calculateTotal: true,
      }),
    );
  });

  it('does not patch anything when no message carries the deleted keyword', async () => {
    const queryEmails = vi.fn().mockResolvedValue({ ids: [], position: 0, total: 0 });
    const bulkSetEmails = vi.fn();
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      queryEmails,
      bulkSetEmails,
    });

    await provider.removeKeywordFromMessages('account-1', '$label_work');

    expect(bulkSetEmails).not.toHaveBeenCalled();
  });
});
