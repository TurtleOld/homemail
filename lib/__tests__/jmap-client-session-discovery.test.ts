/**
 * Session discovery of the JMAP client (RFC 8620, section 2.2).
 *
 * `/.well-known/jmap` answers with the Session object itself; there is no
 * `Session/get` method in JMAP, so a client that falls back to one cannot
 * discover a server whose direct session endpoint is unavailable.
 */

import { describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';
import { isCredentialRejection } from '@/lib/oauth-errors';

const SESSION_RESOURCE = {
  apiUrl: 'http://127.0.0.1:8080/jmap/',
  downloadUrl: 'http://127.0.0.1:8080/jmap/download/{accountId}/{blobId}/{name}?accept={type}',
  uploadUrl: 'http://127.0.0.1:8080/jmap/upload/{accountId}/',
  eventSourceUrl: 'http://127.0.0.1:8080/jmap/eventsource/?types={types}',
  accounts: {
    'jmap-account': {
      id: 'jmap-account',
      name: 'user@example.test',
      isPersonal: true,
      isReadOnly: false,
      accountCapabilities: {},
    },
  },
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  capabilities: {},
};

describe('JMAPClient session discovery', () => {
  it('reads the session straight from /.well-known/jmap without calling Session/get', async () => {
    const client = new JMAPClient('http://127.0.0.1:8080', 'token', 'account-1');
    const fetchMock = vi.fn(async (url: string | URL, _init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/jmap/session')) {
        return new Response('', { status: 404 });
      }
      if (target.endsWith('/.well-known/jmap')) {
        return new Response(JSON.stringify(SESSION_RESOURCE), { status: 200 });
      }
      return new Response('unexpected request', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const session = await client.getSession();

      expect(session.accounts['jmap-account']?.id).toBe('jmap-account');
      expect(session.apiUrl).toBe('http://127.0.0.1:8080/jmap');
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
        'http://127.0.0.1:8080/jmap/session',
        'http://127.0.0.1:8080/.well-known/jmap',
      ]);
      expect(fetchMock.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not retry /.well-known/jmap when the direct session endpoint answers 401', async () => {
    const client = new JMAPClient('http://127.0.0.1:8080', 'token', 'account-401');
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith('/jmap/session')) {
        return new Response('', { status: 401 });
      }
      return new Response('unexpected request', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const failure = await client.getSession().catch((caught: unknown) => caught);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('401');
      expect(isCredentialRejection(failure)).toBe(true);
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
        'http://127.0.0.1:8080/jmap/session',
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects a discovery response that carries no account', async () => {
    const client = new JMAPClient('http://127.0.0.1:8080', 'token', 'account-2');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) =>
        String(url).endsWith('/.well-known/jmap')
          ? new Response(JSON.stringify({ apiUrl: 'http://127.0.0.1:8080/jmap/' }), { status: 200 })
          : new Response('', { status: 404 })
      )
    );

    try {
      await expect(client.getSession()).rejects.toThrow(/No accounts found/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
