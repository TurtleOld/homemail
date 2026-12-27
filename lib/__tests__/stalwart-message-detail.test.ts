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

const SESSION = {
  primaryAccounts: { mail: 'jmap-account' },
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

/**
 * Builds an email the Stalwart provider can map to a message detail.
 *
 * Args:
 *   overrides: Fields replacing the defaults of the message.
 *
 * Returns:
 *   An Email/get object.
 */
function email(overrides: Record<string, unknown> = {}) {
  return {
    id: 'message-1',
    threadId: 'thread-1',
    mailboxIds: { inbox: true },
    keywords: {},
    size: 42,
    receivedAt: '2026-07-18T10:00:00Z',
    from: [{ email: 'sender@example.test', name: 'Sender' }],
    to: [{ email: 'recipient@example.test' }],
    subject: 'Message',
    ...overrides,
  };
}

describe('StalwartJMAPProvider message details', () => {
  it('requests and maps Reply-To addresses so replies go to them', async () => {
    const getEmails = vi.fn().mockResolvedValue([
      email({
        replyTo: [{ email: 'replies@example.test', name: 'Support' }],
      }),
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails,
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(getEmails.mock.calls[0][1].properties).toContain('replyTo');
    expect(message?.replyTo).toEqual([{ email: 'replies@example.test', name: 'Support' }]);
  });

  it('keeps attachments whose disposition is null', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([
        email({
          bodyStructure: {
            type: 'multipart/mixed',
            subParts: [
              { partId: 'body', type: 'text/plain', blobId: 'body-blob' },
              {
                blobId: 'attachment-blob',
                type: 'application/pdf',
                name: 'report.pdf',
                size: 9,
                disposition: null,
              },
            ],
          },
          bodyValues: { body: { value: 'Hello' } },
          textBody: [{ partId: 'body', type: 'text/plain' }],
        }),
      ]),
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.attachments).toEqual([
      expect.objectContaining({
        id: 'attachment-blob',
        filename: 'report.pdf',
        mime: 'application/pdf',
        size: 9,
        disposition: 'attachment',
      }),
    ]);
  });

  it('maps an inline body part with its content id', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([
        email({
          bodyStructure: {
            type: 'multipart/related',
            subParts: [
              { partId: 'body', type: 'text/html', blobId: 'body-blob' },
              {
                blobId: 'blob-logo',
                type: 'image/png',
                name: 'logo.png',
                size: 12,
                disposition: 'inline',
                cid: 'logo@homemail',
              },
            ],
          },
          bodyValues: { body: { value: '<p><img src="cid:logo@homemail"></p>' } },
          htmlBody: [{ partId: 'body', type: 'text/html' }],
        }),
      ]),
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.attachments).toEqual([
      expect.objectContaining({
        id: 'blob-logo',
        filename: 'logo.png',
        mime: 'image/png',
        contentId: 'logo@homemail',
        disposition: 'inline',
      }),
    ]);
  });

  it('joins multiple text and HTML body parts instead of overwriting them', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([
        email({
          bodyValues: {
            'text-1': { value: 'first paragraph' },
            'text-2': { value: 'second paragraph' },
            'html-1': { value: '<p>first</p>' },
            'html-2': { value: '<p>second</p>' },
          },
          textBody: [
            { partId: 'text-1', type: 'text/plain' },
            { partId: 'text-2', type: 'text/plain' },
          ],
          htmlBody: [
            { partId: 'html-1', type: 'text/html' },
            { partId: 'html-2', type: 'text/html' },
          ],
        }),
      ]),
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.body.text).toBe('first paragraph\nsecond paragraph');
    expect(message?.body.html).toBe('<p>first</p>\n<p>second</p>');
  });

  it('reads the top Authentication-Results header instead of a forged lower one', async () => {
    const getEmails = vi.fn().mockResolvedValue([
      email({
        'header:Authentication-Results:all': [
          'mx.example.test; spf=pass smtp.mailfrom=sender@example.test; dkim=pass header.d=example.test; dmarc=pass header.from=example.test',
          'mx.forged.test; spf=fail; dkim=fail; dmarc=fail',
        ],
        'header:Received-SPF:all': [],
      }),
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails,
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(getEmails.mock.calls[0][1].properties).toContain(
      'header:Authentication-Results:all'
    );
    expect(
      getEmails.mock.calls[0][1].properties.some((prop: string) => prop.includes(':asText'))
    ).toBe(false);
    expect(message?.authResults).toEqual({ spf: 'pass', dkim: 'pass', dmarc: 'pass' });
  });

  it('parses the leading status and domain of a Received-SPF header as SPF fallback', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([
        email({
          'header:Authentication-Results:all': [],
          'header:Received-SPF:all': [
            'Pass (sender SPF authorized) identity=mailfrom; client-ip=192.0.2.1; envelope-from="user@example.test"; helo=mail.example.test',
            'Fail (forged) identity=mailfrom; envelope-from=forged@evil.test',
          ],
        }),
      ]),
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.authResults?.spf).toBe('pass');
  });

  it('ignores Authentication-Results from an untrusted authserv-id', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([
        email({
          'header:Authentication-Results:all': [
            'mx.attacker.test; spf=pass smtp.mailfrom=sender@example.test; dkim=pass header.d=example.test; dmarc=pass header.from=example.test',
          ],
          'header:Received-SPF:all': [
            'Pass (sender SPF authorized) identity=mailfrom; envelope-from="user@example.test"; helo=mail.example.test',
          ],
        }),
      ]),
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.authResults).toEqual({ spf: 'none', dkim: 'none', dmarc: 'none' });
  });

  it('does not treat an HTML attachment as the HTML body when the message has plain text', async () => {
    const downloadBlob = vi
      .fn()
      .mockResolvedValue(new Response('<h1>attached page</h1>', { status: 200 }));
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([
        email({
          bodyStructure: {
            type: 'multipart/mixed',
            subParts: [
              { partId: 'text', type: 'text/plain', blobId: 'text-blob' },
              {
                partId: 'html-attachment',
                type: 'text/html',
                blobId: 'html-attachment-blob',
                name: 'page.html',
                size: 20,
                disposition: 'attachment',
              },
            ],
          },
          bodyValues: {
            text: { value: 'plain body' },
            'html-attachment': { value: '<h1>attached page</h1>' },
          },
          textBody: [{ partId: 'text', type: 'text/plain' }],
          htmlBody: [],
          attachments: [
            {
              blobId: 'html-attachment-blob',
              type: 'text/html',
              name: 'page.html',
              size: 20,
              disposition: 'attachment',
            },
          ],
        }),
      ]),
      downloadBlob,
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.body.text).toBe('plain body');
    expect(message?.body.html).toBeUndefined();
    expect(downloadBlob).not.toHaveBeenCalled();
    expect(message?.attachments).toEqual([
      expect.objectContaining({ id: 'html-attachment-blob', filename: 'page.html' }),
    ]);
  });

  it('does not put an HTML body part from textBody into body.text', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([
        email({
          bodyValues: {
            html: { value: '<style>.hidden { color: red; }</style><p>Hello</p>' },
          },
          textBody: [{ partId: 'html', type: 'text/html' }],
          htmlBody: [{ partId: 'html', type: 'text/html' }],
        }),
      ]),
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.body.text).toBeUndefined();
    expect(message?.body.html).toBe('<style>.hidden { color: red; }</style><p>Hello</p>');
  });

  it('escapes plain text parts placed in htmlBody and keeps their order', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([
        email({
          bodyValues: {
            'plain-1': { value: 'first & <b>bold</b>' },
            'html-1': { value: '<p>html middle</p>' },
            'plain-2': { value: 'second > first' },
          },
          htmlBody: [
            { partId: 'plain-1', type: 'text/plain' },
            { partId: 'html-1', type: 'text/html' },
            { partId: 'plain-2', type: 'text/plain' },
          ],
        }),
      ]),
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.body.html).toBe(
      'first &amp; &lt;b&gt;bold&lt;/b&gt;\n<p>html middle</p>\nsecond &gt; first'
    );
  });
});
