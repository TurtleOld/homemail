/**
 * Every network request of the JMAP client carries an explicit timeout.
 *
 * A hung JMAP server must not block the workers that poll it for the whole
 * lifetime of the process.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';

const SESSION_URL = 'http://127.0.0.1:8080/jmap/session';
const WELL_KNOWN_URL = 'http://127.0.0.1:8080/.well-known/jmap';
const API_URL = 'http://127.0.0.1:8080/jmap';

const SESSION = {
  apiUrl: API_URL,
  downloadUrl: 'http://127.0.0.1:8080/jmap/download/{accountId}/{blobId}/{name}',
  uploadUrl: 'http://127.0.0.1:8080/jmap/upload/{accountId}/',
  accounts: { 'account-1': { id: 'account-1', name: 'user@example.test' } },
  primaryAccounts: { mail: 'account-1' },
  capabilities: {},
};

/**
 * Returns the options of one fetch call.
 *
 * Args:
 *   fetchMock: Stub standing in for fetch.
 *   index: Call index to read.
 *
 * Returns:
 *   Request options passed to fetch.
 */
function requestOptions(fetchMock: ReturnType<typeof vi.fn>, index = 0): RequestInit {
  return (fetchMock.mock.calls[index]?.[1] ?? {}) as RequestInit;
}

describe('JMAPClient request timeouts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('times out both session discovery requests', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url) === SESSION_URL) {
        return new Response('', { status: 404 });
      }
      if (String(url) === WELL_KNOWN_URL) {
        return new Response(JSON.stringify(SESSION), { status: 200 });
      }
      return new Response('unexpected request', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new JMAPClient('http://127.0.0.1:8080', 'token', 'account-1');
    await client.getSession();

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([SESSION_URL, WELL_KNOWN_URL]);
    for (const index of [0, 1]) {
      expect(requestOptions(fetchMock, index).signal).toBeInstanceOf(AbortSignal);
    }
    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
  });

  it('times out a JMAP request', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ methodResponses: [['Mailbox/get', { list: [] }, '0']] }), {
        status: 200,
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = new JMAPClient('http://127.0.0.1:8080', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue({ apiUrl: API_URL } as never);
    await client.request([['Mailbox/get', { accountId: 'account-1' }, '0']]);

    expect(requestOptions(fetchMock).signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
  });

  it('times out a request that uses extra capabilities', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ methodResponses: [['Identity/get', { list: [] }, '0']] }), {
        status: 200,
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = new JMAPClient('http://127.0.0.1:8080', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue({ apiUrl: API_URL } as never);
    await client.requestWithUsing([['Identity/get', { accountId: 'account-1' }, '0']], [
      'urn:ietf:params:jmap:core',
    ]);

    expect(requestOptions(fetchMock).signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
  });

  it('times out a blob download', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn().mockResolvedValue(new Response('raw bytes', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new JMAPClient('http://127.0.0.1:8080', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue({
      apiUrl: API_URL,
      downloadUrl: 'http://127.0.0.1:8080/jmap/download/{accountId}/{blobId}/{name}',
      uploadUrl: 'http://127.0.0.1:8080/jmap/upload/{accountId}/',
    } as never);
    await client.downloadBlob('blob-1', 'account-1', { name: 'a.bin' });

    expect(requestOptions(fetchMock).signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
  });

  it('times out a blob upload', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ blobId: 'blob-2' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new JMAPClient('http://127.0.0.1:8080', 'token', 'account-1');
    vi.spyOn(client, 'getSession').mockResolvedValue({
      apiUrl: API_URL,
      downloadUrl: 'http://127.0.0.1:8080/jmap/download/{accountId}/{blobId}/{name}',
      uploadUrl: 'http://127.0.0.1:8080/jmap/upload/{accountId}/',
    } as never);
    await client.uploadBlob(Buffer.from('data'), 'account-1', 'application/octet-stream');

    expect(requestOptions(fetchMock).signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
  });
});
