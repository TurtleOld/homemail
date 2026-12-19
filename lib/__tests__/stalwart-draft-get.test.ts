/**
 * Reading a stored draft back out through the Stalwart JMAP provider.
 *
 * `Email/get` only inlines body values when the request asks for them, so a
 * draft read without the flags comes back with an empty body.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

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

const SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  accounts: { 'jmap-account': {} },
};

describe('StalwartJMAPProvider getDraft', () => {
  it('asks for inlined HTML and text body values', async () => {
    const getEmails = vi.fn().mockResolvedValue([
      {
        id: 'draft-1',
        to: [{ email: 'recipient@example.test' }],
        subject: 'Draft',
        bodyValues: { htmlPart: { value: '<p>Hello</p>' } },
        htmlBody: [{ partId: 'htmlPart', type: 'text/html' }],
      },
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails,
    });

    const draft = await provider.getDraft('account-1', 'draft-1');

    expect(getEmails).toHaveBeenCalledWith(
      ['draft-1'],
      expect.objectContaining({
        accountId: 'jmap-account',
        fetchHTMLBodyValues: true,
        fetchTextBodyValues: true,
      })
    );
    expect(draft?.html).toBe('<p>Hello</p>');
  });

  it('loads attachment references of the draft including inline parts', async () => {
    const getEmails = vi.fn().mockResolvedValue([
      {
        id: 'draft-1',
        to: [{ email: 'recipient@example.test' }],
        subject: 'Draft',
        bodyValues: { htmlPart: { value: '<p><img src="cid:logo@example.test"></p>' } },
        htmlBody: [{ partId: 'htmlPart', type: 'text/html' }],
        attachments: [
          {
            blobId: 'blob-logo',
            name: 'logo.png',
            type: 'image/png',
            size: 12,
            cid: 'logo@example.test',
            disposition: 'inline',
          },
          {
            blobId: 'blob-report',
            name: 'report.pdf',
            type: 'application/pdf',
            size: 100,
            disposition: 'attachment',
          },
        ],
      },
    ]);
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails,
    });

    const draft = await provider.getDraft('account-1', 'draft-1');

    expect(getEmails).toHaveBeenCalledWith(
      ['draft-1'],
      expect.objectContaining({
        properties: expect.arrayContaining(['attachments', 'bodyStructure']),
      })
    );
    expect(draft?.attachments).toEqual([
      {
        filename: 'logo.png',
        mime: 'image/png',
        size: 12,
        blobId: 'blob-logo',
        disposition: 'inline',
        contentId: 'logo@example.test',
      },
      {
        filename: 'report.pdf',
        mime: 'application/pdf',
        size: 100,
        blobId: 'blob-report',
      },
    ]);
  });

  it('returns null for a draft the server does not return', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([]),
    });

    await expect(provider.getDraft('account-1', 'missing')).resolves.toBeNull();
  });

  it('propagates a reauthorization error instead of reporting a missing draft', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockRejectedValue(new OAuthReauthorizationRequiredError()),
    });

    await expect(provider.getDraft('account-1', 'draft-1')).rejects.toBeInstanceOf(
      OAuthReauthorizationRequiredError
    );
  });
});
