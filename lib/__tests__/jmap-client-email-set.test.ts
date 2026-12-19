import { describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';

function clientWithMockedRequest(
  methodResponse: [string, any, string],
  maxObjectsInSet = 200
) {
  const client = new JMAPClient('https://stalwart.example.test', 'token', 'account-1');
  vi.spyOn(client, 'getSession').mockResolvedValue({
    apiUrl: 'https://stalwart.example.test/jmap',
    capabilities: {
      'urn:ietf:params:jmap:core': { maxObjectsInSet },
    },
  } as never);
  (client as unknown as { request: (...args: any[]) => Promise<any> }).request = vi
    .fn()
    .mockResolvedValue({ methodResponses: [methodResponse] });
  return client;
}

describe('JMAPClient Email/set notUpdated handling', () => {
  it('bulkSetEmails throws when the server silently refuses to update a message (e.g. a rejected Junk move)', async () => {
    const client = clientWithMockedRequest([
      'Email/set',
      {
        updated: {},
        notUpdated: { 'message-1': { type: 'forbidden', description: 'cannot move to Junk directly' } },
      },
      '0',
    ]);

    await expect(client.bulkSetEmails({ 'message-1': { mailboxIds: { 'spam-mailbox': true } } })).rejects.toThrow(
      /message-1/
    );
  });

  it('continues applying later batches when the first batch reports a notFound rejection', async () => {
    const client = clientWithMockedRequest(['Email/set', {}, '0'], 1);
    const request = (
      client as unknown as {
        request: {
          mockImplementation: (
            fn: (methodCalls: Array<[string, Record<string, any>, string]>) => Promise<unknown>
          ) => void;
          mock: { calls: Array<[Array<[string, Record<string, any>, string]>]> };
        };
      }
    ).request;
    request.mockImplementation(async (methodCalls) => {
      const update = methodCalls[0]?.[1]?.update ?? {};
      const ids = Object.keys(update);
      if (ids.includes('message-1')) {
        return {
          methodResponses: [
            ['Email/set', { updated: {}, notUpdated: { 'message-1': { type: 'notFound' } } }, '0'],
          ],
        };
      }
      return {
        methodResponses: [
          [
            'Email/set',
            {
              updated: Object.fromEntries(ids.map((id) => [id, null])),
            },
            '0',
          ],
        ],
      };
    });

    await expect(
      client.bulkSetEmails({
        'message-1': { 'keywords/$label_work': true },
        'message-2': { 'keywords/$label_work': true },
      })
    ).rejects.toMatchObject({
      notUpdated: { 'message-1': { type: 'notFound' } },
    });

    const sentBatches = request.mock.calls.map(([calls]) =>
      Object.keys(calls[0]?.[1]?.update ?? {})
    );
    expect(sentBatches).toEqual([['message-1'], ['message-2']]);
  });

  it('bulkSetEmails resolves when every message was actually updated', async () => {
    const client = clientWithMockedRequest([
      'Email/set',
      { updated: { 'message-1': null } },
      '0',
    ]);

    await expect(
      client.bulkSetEmails({ 'message-1': { mailboxIds: { 'spam-mailbox': true } } })
    ).resolves.toBeUndefined();
  });

  it('attaches the structured notUpdated map to the thrown error', async () => {
    const client = clientWithMockedRequest([
      'Email/set',
      { updated: {}, notUpdated: { 'message-1': { type: 'notFound' } } },
      '0',
    ]);

    let caught: unknown;
    try {
      await client.setEmailFlags('message-1', { 'keywords/$label_work': null });
    } catch (error) {
      caught = error;
    }

    expect(caught).toEqual(
      expect.objectContaining({
        notUpdated: { 'message-1': { type: 'notFound' } },
      }),
    );
  });

  it('setEmailFlags throws when the server silently refuses to update the message', async () => {
    const client = clientWithMockedRequest([
      'Email/set',
      { updated: {}, notUpdated: { 'message-1': { type: 'forbidden' } } },
      '0',
    ]);

    await expect(client.setEmailFlags('message-1', { mailboxIds: { 'spam-mailbox': true } })).rejects.toThrow(
      /message-1/
    );
  });
});

describe('JMAPClient Email/set notDestroyed handling', () => {
  it('destroyEmails throws when the server refuses to destroy a message', async () => {
    const client = clientWithMockedRequest([
      'Email/set',
      {
        destroyed: [],
        notDestroyed: { 'message-1': { type: 'notFound', description: 'already moved' } },
      },
      '0',
    ]);

    await expect(client.destroyEmails(['message-1'])).rejects.toThrow(/message-1/);
  });

  it('destroyEmails resolves when every message was actually destroyed', async () => {
    const client = clientWithMockedRequest([
      'Email/set',
      { destroyed: ['message-1'] },
      '0',
    ]);

    await expect(client.destroyEmails(['message-1'])).resolves.toBeUndefined();
  });
});

describe('JMAPClient Email/set batching', () => {
  it('splits updates and destroys by the session maxObjectsInSet', async () => {
    const client = clientWithMockedRequest(['Email/set', { updated: {}, destroyed: [] }, '0'], 2);
    const request = (client as unknown as {
      request: {
        mockClear: () => void;
        mockImplementation: (
          fn: (methodCalls: Array<[string, Record<string, any>, string]>) => Promise<unknown>
        ) => void;
        mock: { calls: Array<[Array<[string, Record<string, any>, string]>]> };
      };
    }).request;
    request.mockImplementation(async (methodCalls) => {
      const args = methodCalls[0]?.[1] ?? {};
      return {
        methodResponses: [
          [
            'Email/set',
            {
              updated: Object.fromEntries(
                Object.keys(args.update ?? {}).map((id) => [id, null])
              ),
              destroyed: args.destroy ?? [],
            },
            '0',
          ],
        ],
      };
    });

    await client.bulkSetEmails({
      'message-1': { 'keywords/$seen': true },
      'message-2': { 'keywords/$seen': true },
      'message-3': { 'keywords/$seen': true },
    });

    expect(request.mock.calls.map(([calls]) => Object.keys(calls[0][1].update))).toEqual([
      ['message-1', 'message-2'],
      ['message-3'],
    ]);

    request.mockClear();
    await client.destroyEmails(['message-1', 'message-2', 'message-3']);

    expect(request.mock.calls.map(([calls]) => calls[0][1].destroy)).toEqual([
      ['message-1', 'message-2'],
      ['message-3'],
    ]);
  });
});
