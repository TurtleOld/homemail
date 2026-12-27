/**
 * Batched message lookups of the Stalwart JMAP provider.
 *
 * Export and subscription detection read many messages at once; each has to
 * cost one Email/get call that names the whole selection and asks only for the
 * properties that feature needs.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'account-1' },
  accounts: { 'account-1': { name: 'owner@example.test' } },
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

describe('StalwartJMAPProvider getMessageSources', () => {
  it('resolves every message of the selection with one Email/get call', async () => {
    const getEmails = vi.fn().mockResolvedValue([
      {
        id: 'message-1',
        blobId: 'blob-1',
        size: 11,
        from: [{ email: 'alice@example.test', name: 'Alice' }],
        to: [{ email: 'owner@example.test' }],
        subject: 'First',
      },
      {
        id: 'message-2',
        blobId: 'blob-2',
        size: 22,
        from: [{ email: 'bob@example.test' }],
        to: [],
        subject: 'Second',
      },
    ]);
    const downloadBlob = vi.fn().mockResolvedValue(
      new Response(new TextEncoder().encode('raw-bytes'), { status: 200 })
    );
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails,
      downloadBlob,
    });

    const sources = await provider.getMessageSources('account-1', ['message-1', 'message-2']);

    expect(getEmails).toHaveBeenCalledTimes(1);
    expect(getEmails.mock.calls[0][0]).toEqual(['message-1', 'message-2']);
    expect(sources.get('message-1')?.diagnostics.subject).toBe('First');
    expect(sources.get('message-1')?.size).toBe(11);
    expect(sources.get('message-2')?.diagnostics.from).toEqual({ email: 'bob@example.test' });
    expect(downloadBlob).not.toHaveBeenCalled();

    const body = await sources.get('message-2')!.openStream();
    expect(new TextDecoder().decode(await new Response(body).arrayBuffer())).toBe('raw-bytes');
    expect(downloadBlob).toHaveBeenCalledWith('blob-2', 'account-1', {
      name: 'message-2.eml',
      type: 'message/rfc822',
    });
  });

  it('leaves a message without a content blob out of the result', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi
        .fn()
        .mockResolvedValue([{ id: 'message-1', from: [{ email: 'alice@example.test' }] }]),
    });

    const sources = await provider.getMessageSources('account-1', ['message-1']);

    expect(sources.size).toBe(0);
  });

  it('reads a single source through the same batch call', async () => {
    const getEmails = vi.fn().mockResolvedValue([
      { id: 'message-1', blobId: 'blob-1', from: [{ email: 'alice@example.test' }] },
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails,
    });

    const source = await provider.getMessageSource('account-1', 'message-1');

    expect(source?.size).toBe(0);
    expect(getEmails).toHaveBeenCalledTimes(1);
  });
});

describe('StalwartJMAPProvider getMessageHeaders', () => {
  it('reads only the requested headers of the batch in one Email/get call', async () => {
    const getEmails = vi.fn().mockResolvedValue([
      {
        id: 'message-2',
        from: [{ email: 'news@example.test', name: 'News' }],
        receivedAt: '2026-10-02T10:00:00Z',
        'header:List-Unsubscribe': ' <https://example.test/unsubscribe?id=2>\r\n ',
      },
      {
        id: 'message-1',
        from: [{ email: 'friend@example.test' }],
        receivedAt: '2026-10-01T10:00:00Z',
      },
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails,
    });

    const summaries = await provider.getMessageHeaders(
      'account-1',
      ['message-1', 'message-2', 'gone'],
      ['List-Unsubscribe', 'List-Unsubscribe-Post']
    );

    expect(getEmails).toHaveBeenCalledTimes(1);
    expect(getEmails.mock.calls[0][0]).toEqual(['message-1', 'message-2', 'gone']);
    const properties: string[] = getEmails.mock.calls[0][1].properties;
    expect(properties).toEqual(
      expect.arrayContaining(['id', 'from', 'receivedAt', 'header:List-Unsubscribe'])
    );
    expect(properties.some((prop) => prop.includes(':asText'))).toBe(false);
    expect(properties).not.toContain('bodyStructure');
    expect(summaries).toEqual([
      {
        id: 'message-1',
        from: { email: 'friend@example.test' },
        date: new Date('2026-10-01T10:00:00Z'),
        headers: {},
      },
      {
        id: 'message-2',
        from: { email: 'news@example.test', name: 'News' },
        date: new Date('2026-10-02T10:00:00Z'),
        headers: { 'list-unsubscribe': '<https://example.test/unsubscribe?id=2>' },
      },
    ]);
  });
});
