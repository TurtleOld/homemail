/**
 * Blob download behaviour of the JMAP client (RFC 8620, sections 2 and 6.2).
 *
 * The session hands out one URI template whose variables must all be
 * substituted and percent-encoded, and the resulting URL has to go through the
 * address resolution the rest of the client uses — otherwise the container name
 * in the template is not reachable from this process.
 */

import { describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';

/**
 * Builds a client whose session answers with the given download template.
 *
 * Args:
 *   downloadUrl: Download URI template the session reports.
 *
 * Returns:
 *   A client that never contacts a server.
 */
function clientWithSession(downloadUrl: string) {
  const client = new JMAPClient(
    'https://stalwart.example.test',
    'token',
    'account-1'
  );
  vi.spyOn(client, 'getSession').mockResolvedValue({
    apiUrl: 'https://stalwart.example.test/jmap/',
    downloadUrl,
    uploadUrl: 'https://stalwart.example.test/jmap/upload/{accountId}/',
    accounts: { 'account-1': { id: 'account-1' } },
    primaryAccounts: { 'urn:ietf:params:jmap:mail': 'account-1' },
    capabilities: {},
  } as never);
  return client;
}

const TEMPLATE =
  'https://stalwart.example.test/jmap/download/{accountId}/{blobId}/{name}?accept={type}';
const ENCODED_TEMPLATE =
  'https://stalwart.example.test/jmap/download/%7BaccountId%7D/%7BblobId%7D/%7Bname%7D?accept=%7Btype%7D';

describe('JMAPClient.getBlobDownloadUrl', () => {
  it('substitutes and percent-encodes blob id, name and type', async () => {
    const client = clientWithSession(TEMPLATE);

    const url = await client.getBlobDownloadUrl(
      'blob/1+2',
      'account-1',
      'my report (1).pdf',
      'application/pdf'
    );

    expect(url).toBe(
      'https://stalwart.example.test/jmap/download/account-1/blob%2F1%2B2/my%20report%20(1).pdf?accept=application%2Fpdf'
    );
  });

  it('handles a template the server already percent-encoded', async () => {
    const client = clientWithSession(ENCODED_TEMPLATE);

    const url = await client.getBlobDownloadUrl(
      'blob-1',
      'account-1',
      'a b.pdf',
      'application/pdf'
    );

    expect(url).toBe(
      'https://stalwart.example.test/jmap/download/account-1/blob-1/a%20b.pdf?accept=application%2Fpdf'
    );
  });

  it('does not substitute a template variable that appears inside the file name', async () => {
    const client = clientWithSession(TEMPLATE);

    const url = await client.getBlobDownloadUrl(
      'blob-1',
      'account-1',
      'report-{type}.pdf',
      'application/pdf'
    );

    expect(url).toBe(
      'https://stalwart.example.test/jmap/download/account-1/blob-1/report-%7Btype%7D.pdf?accept=application%2Fpdf'
    );
  });

  it('falls back to a generic name and binary type when the call site has neither', async () => {
    const client = clientWithSession(TEMPLATE);

    const url = await client.getBlobDownloadUrl('blob-1', 'account-1');

    expect(url).toBe(
      'https://stalwart.example.test/jmap/download/account-1/blob-1/attachment?accept=application%2Foctet-stream'
    );
  });

  it('keeps a template without a type variable usable', async () => {
    const client = clientWithSession(
      'https://stalwart.example.test/jmap/download/{accountId}/{blobId}/{name}'
    );

    const url = await client.getBlobDownloadUrl('blob-1', 'account-1', 'a.eml', 'message/rfc822');

    expect(url).toBe('https://stalwart.example.test/jmap/download/account-1/blob-1/a.eml');
  });
});

describe('JMAPClient.downloadBlob', () => {
  it('requests the blob through the resolved address, not the raw session URL', async () => {
    const client = clientWithSession(
      'http://stalwart:8080/jmap/download/{accountId}/{blobId}/{name}?accept={type}'
    );
    const resolveUrlToIp = vi
      .spyOn(
        client as unknown as { resolveUrlToIp: (url: string) => Promise<string> },
        'resolveUrlToIp'
      )
      .mockResolvedValue('http://172.17.0.2:8080/jmap/download/account-1/blob-1/a.eml');
    const fetchMock = vi.fn().mockResolvedValue(new Response('raw bytes', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const response = await client.downloadBlob('blob-1', 'account-1', {
        name: 'a.eml',
        type: 'message/rfc822',
      });

      expect(await response.text()).toBe('raw bytes');
      expect(resolveUrlToIp).toHaveBeenCalledWith(
        'http://stalwart:8080/jmap/download/account-1/blob-1/a.eml?accept=message%2Frfc822'
      );
      expect(fetchMock).toHaveBeenCalledWith(
        'http://172.17.0.2:8080/jmap/download/account-1/blob-1/a.eml',
        {
          headers: { Authorization: 'Bearer token' },
          signal: expect.any(AbortSignal),
        }
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
