import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const originalAuthServId = process.env.STALWART_AUTH_SERV_ID;

beforeEach(() => {
  process.env.STALWART_AUTH_SERV_ID = 'mx.example.test';
});

afterEach(() => {
  if (originalAuthServId === undefined) {
    delete process.env.STALWART_AUTH_SERV_ID;
  } else {
    process.env.STALWART_AUTH_SERV_ID = originalAuthServId;
  }
});

function mockClient(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    getSession: vi.fn().mockResolvedValue({
      primaryAccounts: { mail: 'jmap-account' },
      accounts: { 'jmap-account': {} },
    }),
    getEmails: vi.fn().mockResolvedValue([
      {
        id: 'message-1',
        blobId: 'server-blob-42',
        from: [{ email: 'sender@example.test' }],
        to: [{ email: 'recipient@example.test' }],
        subject: 'Quarterly report',
        size: 1234,
        'header:Message-ID': ' <abc@example.test>\r\n',
        'header:Authentication-Results:all': [
          ' mx.example.test;\r\n dkim=pass header.d=example.test; spf=pass smtp.mailfrom=sender@example.test; dmarc=pass header.from=example.test',
        ],
        'header:Received-SPF:all': [],
        'header:DKIM-Signature:all': ['v=1; d=example.test; s=selector'],
      },
    ]),
    downloadBlob: vi.fn().mockResolvedValue(new Response('raw rfc822 bytes', { status: 200 })),
    ...overrides,
  };
}

function withMockedClient(provider: StalwartJMAPProvider, client: ReturnType<typeof mockClient>) {
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi.fn().mockResolvedValue(client);
}

describe('StalwartJMAPProvider.getMessageSource', () => {
  it('downloads the server-returned top-level message blob, not a client-supplied id', async () => {
    const provider = new StalwartJMAPProvider();
    const client = mockClient();
    withMockedClient(provider, client);

    const handle = await provider.getMessageSource('account-1', 'message-1');
    expect(handle).not.toBeNull();
    const stream = await handle!.openStream();
    expect(await new Response(stream).text()).toBe('raw rfc822 bytes');

    expect(client.downloadBlob).toHaveBeenCalledWith('server-blob-42', 'jmap-account', {
      name: 'message-1.eml',
      type: 'message/rfc822',
    });
  });

  it('reports diagnostics with server-provided domains, defaulting missing checks to unavailable', async () => {
    const provider = new StalwartJMAPProvider();
    const client = mockClient();
    withMockedClient(provider, client);

    const handle = await provider.getMessageSource('account-1', 'message-1');

    const requestedProperties: string[] = client.getEmails.mock.calls[0][1].properties;
    expect(requestedProperties).toEqual(
      expect.arrayContaining([
        'header:Message-ID',
        'header:Authentication-Results:all',
        'header:Received-SPF:all',
        'header:DKIM-Signature:all',
      ])
    );
    expect(requestedProperties.some((prop) => prop.includes(':asText'))).toBe(false);
    expect(handle?.size).toBe(1234);
    expect(handle?.diagnostics).toMatchObject({
      messageId: '<abc@example.test>',
      spf: { status: 'pass', domain: 'example.test' },
      dkim: { status: 'pass', domain: 'example.test' },
      dmarc: { status: 'pass', domain: 'example.test' },
    });
  });

  it('marks a check unavailable when the server supplied no result, instead of implying pass or fail', async () => {
    const provider = new StalwartJMAPProvider();
    withMockedClient(
      provider,
      mockClient({
        getEmails: vi.fn().mockResolvedValue([
          {
            id: 'message-1',
            blobId: 'server-blob-99',
            from: [{ email: 'sender@example.test' }],
            to: [],
            subject: 'No auth headers',
            size: 10,
            'header:Authentication-Results:all': [],
            'header:Received-SPF:all': [],
            'header:DKIM-Signature:all': [],
          },
        ]),
      })
    );

    const handle = await provider.getMessageSource('account-1', 'message-1');

    expect(handle?.diagnostics.spf).toEqual({ status: 'unavailable' });
    expect(handle?.diagnostics.dkim).toEqual({ status: 'unavailable', domain: undefined });
    expect(handle?.diagnostics.dmarc).toEqual({ status: 'unavailable' });
  });

  it('resolves the source for a typical multipart message, whose container part has no blobId of its own', async () => {
    const provider = new StalwartJMAPProvider();
    withMockedClient(
      provider,
      mockClient({
        getEmails: vi.fn().mockResolvedValue([
          {
            id: 'message-1',
            blobId: 'server-blob-top-level',
            from: [{ email: 'sender@example.test' }],
            to: [{ email: 'recipient@example.test' }],
            subject: 'Multipart message',
            size: 4321,
            // A multipart/mixed or multipart/alternative container has no
            // raw content blob of its own — only leaf parts do. Real
            // messages hit this path far more often than single-part ones.
            bodyStructure: { type: 'multipart/mixed', blobId: null, subParts: [] },
            'header:Authentication-Results:all': [],
            'header:Received-SPF:all': [],
            'header:DKIM-Signature:all': [],
          },
        ]),
      })
    );

    const handle = await provider.getMessageSource('account-1', 'message-1');

    expect(handle).not.toBeNull();
    expect(handle?.size).toBe(4321);
  });

  it('reads the top Authentication-Results header instead of a forged lower one', async () => {
    const provider = new StalwartJMAPProvider();
    withMockedClient(
      provider,
      mockClient({
        getEmails: vi.fn().mockResolvedValue([
          {
            id: 'message-1',
            blobId: 'server-blob-77',
            from: [{ email: 'sender@example.test' }],
            to: [],
            subject: 'Authentication results',
            size: 10,
            'header:Authentication-Results:all': [
              'mx.example.test; spf=pass smtp.mailfrom=sender@example.test; dkim=pass header.d=example.test; dmarc=pass header.from=example.test',
              'mx.forged.test; spf=fail smtp.mailfrom=evil.test; dkim=fail header.d=evil.test; dmarc=fail header.from=evil.test',
            ],
            'header:Received-SPF:all': [],
            'header:DKIM-Signature:all': [],
          },
        ]),
      })
    );

    const handle = await provider.getMessageSource('account-1', 'message-1');

    expect(handle?.diagnostics.spf).toEqual({ status: 'pass', domain: 'example.test' });
    expect(handle?.diagnostics.dkim).toEqual({ status: 'pass', domain: 'example.test' });
    expect(handle?.diagnostics.dmarc).toEqual({ status: 'pass', domain: 'example.test' });
  });

  it('accepts an authserv-id under the account mailbox domain when configured', async () => {
    const provider = new StalwartJMAPProvider();
    withMockedClient(
      provider,
      mockClient({
        getEmails: vi.fn().mockResolvedValue([
          {
            id: 'message-1',
            blobId: 'server-blob-91',
            from: [{ email: 'sender@example.test' }],
            to: [],
            subject: 'Account domain authentication results',
            size: 10,
            'header:Authentication-Results:all': [
              'mail.example.test; spf=pass smtp.mailfrom=sender@example.test',
            ],
            'header:Received-SPF:all': [],
            'header:DKIM-Signature:all': [],
          },
        ]),
      })
    );

    const handle = await provider.getMessageSource('user@example.test', 'message-1');

    expect(handle?.diagnostics.spf).toEqual({ status: 'pass', domain: 'example.test' });
  });

  it('parses a Received-SPF header when Authentication-Results is absent', async () => {
    const provider = new StalwartJMAPProvider();
    withMockedClient(
      provider,
      mockClient({
        getEmails: vi.fn().mockResolvedValue([
          {
            id: 'message-1',
            blobId: 'server-blob-88',
            from: [{ email: 'sender@example.test' }],
            to: [],
            subject: 'Received-SPF fallback',
            size: 10,
            'header:Authentication-Results:all': [],
            'header:Received-SPF:all': [
              'Pass (sender SPF authorized) identity=mailfrom; client-ip=192.0.2.1; envelope-from="user@example.test"; helo=mail.example.test',
              'Fail (forged) identity=mailfrom; envelope-from=forged@evil.test',
            ],
            'header:DKIM-Signature:all': ['v=1; d=example.test; s=selector'],
          },
        ]),
      })
    );

    const handle = await provider.getMessageSource('account-1', 'message-1');

    expect(handle?.diagnostics.spf).toEqual({ status: 'pass', domain: 'example.test' });
    expect(handle?.diagnostics.dkim).toEqual({ status: 'unavailable', domain: 'example.test' });
    expect(handle?.diagnostics.dmarc).toEqual({ status: 'unavailable' });
  });

  it('takes the helo domain from Received-SPF when identity is helo', async () => {
    const provider = new StalwartJMAPProvider();
    withMockedClient(
      provider,
      mockClient({
        getEmails: vi.fn().mockResolvedValue([
          {
            id: 'message-1',
            blobId: 'server-blob-89',
            from: [{ email: 'sender@example.test' }],
            to: [],
            subject: 'Received-SPF helo identity',
            size: 10,
            'header:Authentication-Results:all': [],
            'header:Received-SPF:all': [
              'Pass (sender SPF authorized) identity=helo; client-ip=192.0.2.1; envelope-from="user@example.test"; helo="mx.sender.example.test"',
            ],
            'header:DKIM-Signature:all': [],
          },
        ]),
      })
    );

    const handle = await provider.getMessageSource('account-1', 'message-1');

    expect(handle?.diagnostics.spf).toEqual({ status: 'pass', domain: 'mx.sender.example.test' });
  });

  it('marks authentication results unavailable when authserv-id is untrusted', async () => {
    const provider = new StalwartJMAPProvider();
    withMockedClient(
      provider,
      mockClient({
        getEmails: vi.fn().mockResolvedValue([
          {
            id: 'message-1',
            blobId: 'server-blob-90',
            from: [{ email: 'sender@example.test' }],
            to: [],
            subject: 'Untrusted authentication results',
            size: 10,
            'header:Authentication-Results:all': [
              'mx.attacker.test; spf=pass smtp.mailfrom=sender@example.test; dkim=pass header.d=example.test; dmarc=pass header.from=example.test',
            ],
            'header:Received-SPF:all': [
              'Pass (sender SPF authorized) identity=mailfrom; envelope-from="user@example.test"; helo=mail.example.test',
            ],
            'header:DKIM-Signature:all': [],
          },
        ]),
      })
    );

    const handle = await provider.getMessageSource('account-1', 'message-1');

    expect(handle?.diagnostics.spf).toEqual({ status: 'unavailable' });
    expect(handle?.diagnostics.dkim).toEqual({ status: 'unavailable', domain: undefined });
    expect(handle?.diagnostics.dmarc).toEqual({ status: 'unavailable' });
  });

  it.each([401, 403])(
    'cancels the body and keeps the HTTP %i status when the source download is unauthorized',
    async (status) => {
      const provider = new StalwartJMAPProvider();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull() {},
        cancel() {
          cancelled = true;
        },
      });
      withMockedClient(
        provider,
        mockClient({
          downloadBlob: vi.fn().mockResolvedValue(new Response(body, { status })),
        })
      );

      const handle = await provider.getMessageSource('account-1', 'message-1');
      const error = await handle!
        .openStream()
        .catch((caught: Error) => caught);

      expect(error).toMatchObject({ status });
      expect(cancelled).toBe(true);
    }
  );

  it('returns null when the message is outside the account scope', async () => {
    const provider = new StalwartJMAPProvider();
    withMockedClient(provider, mockClient({ getEmails: vi.fn().mockResolvedValue([]) }));

    const handle = await provider.getMessageSource('account-1', 'missing');

    expect(handle).toBeNull();
  });
});
