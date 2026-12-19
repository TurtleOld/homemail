/**
 * Transport and origin binding of the JMAP client.
 *
 * The client connects to the configured hostname directly over native DNS and
 * TLS and never sends its bearer token to a URL outside the trusted origins.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  JMAPClient,
  SSE_OPEN_TIMEOUT_MS,
  UntrustedOriginError,
  expandEventSourceUrl,
} from '@/providers/stalwart-jmap/jmap-client';

let accountCounter = 0;

function newClient(baseUrl = 'https://mail.example.test'): JMAPClient {
  accountCounter += 1;
  return new JMAPClient(baseUrl, 'secret', `client-account-${accountCounter}`);
}

const ACCOUNT_SESSION = {
  apiUrl: 'https://mail.example.test/jmap',
  downloadUrl: 'https://mail.example.test/jmap/download/{accountId}/{blobId}/{name}?accept={type}',
  uploadUrl: 'https://mail.example.test/jmap/upload/{accountId}/',
  eventSourceUrl: 'https://mail.example.test/jmap/events/?types={types}',
  accounts: {
    'account-1': {
      id: 'account-1',
      name: 'user@example.test',
      isPersonal: true,
      isReadOnly: false,
      accountCapabilities: {},
    },
  },
  primaryAccounts: { mail: 'account-1' },
  capabilities: {},
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
function fetchInit(fetchMock: ReturnType<typeof vi.fn>, index = 0): RequestInit {
  return (fetchMock.mock.calls[index]?.[1] ?? {}) as RequestInit;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('JMAP client direct transport', () => {
  it('reaches an HTTPS server by hostname without rewriting it to an IPv4 address', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      expect(String(url)).toBe('https://mail.example.test/jmap/session');
      return jsonResponse(ACCOUNT_SESSION);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = newClient();
    const session = await client.getSession();

    expect(session.apiUrl).toBe('https://mail.example.test/jmap');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('connects to an IPv6 literal URL unchanged', async () => {
    const session = {
      ...ACCOUNT_SESSION,
      apiUrl: 'https://[2001:db8::1]:8443/jmap',
      downloadUrl: 'https://[2001:db8::1]:8443/jmap/download/{accountId}/{blobId}/{name}',
      uploadUrl: 'https://[2001:db8::1]:8443/jmap/upload/{accountId}/',
      eventSourceUrl: 'https://[2001:db8::1]:8443/jmap/events/?types={types}',
    };
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith('/jmap/session')) return jsonResponse(session);
      if (String(url).endsWith('/jmap')) {
        return jsonResponse({ methodResponses: [['Mailbox/get', { list: [] }, '0']] });
      }
      return new Response('unexpected request', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = newClient('https://[2001:db8::1]:8443');
    await client.request([['Mailbox/get', { accountId: 'account-1' }, '0']]);

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://[2001:db8::1]:8443/jmap/session',
      'https://[2001:db8::1]:8443/jmap',
    ]);
  });
});

describe('JMAP client discovery redirects', () => {
  it('reads a trusted discovery redirect manually instead of following it automatically', async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/jmap/session')) {
        return new Response('', { status: 404 });
      }
      if (String(url).endsWith('/.well-known/jmap')) {
        return new Response('', {
          status: 302,
          headers: { Location: '/jmap/session-redirected' },
        });
      }
      if (String(url).endsWith('/jmap/session-redirected')) {
        return jsonResponse(ACCOUNT_SESSION);
      }
      return new Response('unexpected request', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = newClient();
    const session = await client.getSession();

    expect(session.apiUrl).toBe('https://mail.example.test/jmap');
    const calls = fetchMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      redirect: (init as RequestInit | undefined)?.redirect,
    }));
    expect(calls).toEqual([
      { url: 'https://mail.example.test/jmap/session', redirect: 'manual' },
      { url: 'https://mail.example.test/.well-known/jmap', redirect: 'manual' },
      { url: 'https://mail.example.test/jmap/session-redirected', redirect: 'manual' },
    ]);
  });

  it('rejects a discovery redirect to an untrusted origin before sending the token there', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith('/jmap/session')) {
        return new Response('', { status: 404 });
      }
      if (String(url).endsWith('/.well-known/jmap')) {
        return new Response('', {
          status: 307,
          headers: { Location: 'https://evil.example.test/jmap' },
        });
      }
      return new Response('unexpected request', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = newClient();

    await expect(client.getSession()).rejects.toBeInstanceOf(UntrustedOriginError);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://mail.example.test/jmap/session',
      'https://mail.example.test/.well-known/jmap',
    ]);
  });

  it('allows a discovery redirect explicitly listed in ALLOWED_STALWART_ORIGINS', async () => {
    vi.stubEnv('ALLOWED_STALWART_ORIGINS', 'https://blob.example.test');
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).startsWith('https://blob.example.test/')) {
        return jsonResponse({ ...ACCOUNT_SESSION, apiUrl: 'https://blob.example.test/jmap' });
      }
      if (String(url).endsWith('/jmap/session')) {
        return new Response('', { status: 404 });
      }
      if (String(url).endsWith('/.well-known/jmap')) {
        return new Response('', {
          status: 302,
          headers: { Location: 'https://blob.example.test/jmap/session' },
        });
      }
      return new Response('unexpected request', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = newClient();
    const session = await client.getSession();

    expect(session.apiUrl).toBe('https://blob.example.test/jmap');
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://mail.example.test/jmap/session',
      'https://mail.example.test/.well-known/jmap',
      'https://blob.example.test/jmap/session',
    ]);
  });
});

describe('JMAP client session origin binding', () => {
  it.each(['apiUrl', 'downloadUrl', 'uploadUrl', 'eventSourceUrl'])(
    'rejects a session %s on an origin outside the trusted set',
    async (field) => {
      const session = {
        ...ACCOUNT_SESSION,
        [field]: 'https://evil.example.test/resource',
      };
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string | URL) =>
          String(url).endsWith('/jmap/session')
            ? jsonResponse(session)
            : new Response('unexpected request', { status: 500 })
        )
      );

      const client = newClient();

      await expect(client.getSession()).rejects.toBeInstanceOf(UntrustedOriginError);
    }
  );

  it('uses an explicitly allowed external blob host for downloads', async () => {
    vi.stubEnv('ALLOWED_STALWART_ORIGINS', 'https://blobs.example.test');
    const session = {
      ...ACCOUNT_SESSION,
      downloadUrl: 'https://blobs.example.test/download/{accountId}/{blobId}/{name}?accept={type}',
    };
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith('/jmap/session')) return jsonResponse(session);
      return new Response('blob', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = newClient();
    const response = await client.downloadBlob('blob-1', 'account-1', { name: 'a.pdf' });

    expect(await response.text()).toBe('blob');
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://blobs.example.test/download/account-1/blob-1/a.pdf?accept=application%2Foctet-stream'
    );
  });

});

describe('JMAP upload and event source URLs', () => {
  it('percent-encodes the account id in the upload URL', async () => {
    const session = {
      ...ACCOUNT_SESSION,
      uploadUrl: 'https://mail.example.test/jmap/upload/%7BaccountId%7D/',
      apiUrl: 'https://mail.example.test/jmap',
    };
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith('/jmap/session')) return jsonResponse(session);
      return jsonResponse({ blobId: 'blob-1' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = newClient();
    await client.uploadBlob(Buffer.from('data'), 'account/../other?x=1', 'text/plain');

    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://mail.example.test/jmap/upload/account%2F..%2Fother%3Fx%3D1/'
    );
  });

  it('expands the eventSourceUrl template variables', () => {
    const url = expandEventSourceUrl(
      'https://mail.example.test/jmap/events/?types={types}&closeafter={closeafter}&ping={ping}',
      { types: ['Email', 'Mailbox'], closeafter: 'no', ping: 300 }
    );

    const parsed = new URL(url);
    expect(parsed.searchParams.get('types')).toBe('Email,Mailbox');
    expect(parsed.searchParams.get('closeafter')).toBe('no');
    expect(parsed.searchParams.get('ping')).toBe('300');
  });

  it('rejects an eventSourceUrl template on an untrusted origin', async () => {
    const session = {
      ...ACCOUNT_SESSION,
      eventSourceUrl: 'https://evil.example.test/events?types={types}',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(session))
    );

    const client = newClient();

    await expect(client.getSession()).rejects.toBeInstanceOf(UntrustedOriginError);
  });
});

describe('JMAP client redirect origin pinning', () => {
  it('refuses a POST redirect to an untrusted origin before sending the body there', async () => {
    const client = newClient();
    vi.spyOn(client, 'getSession').mockResolvedValue(ACCOUNT_SESSION as never);
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) =>
      new Response('', {
        status: 307,
        headers: { Location: 'https://evil.example.test/jmap' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      client.request([['Mailbox/get', { accountId: 'account-1' }, '0']])
    ).rejects.toBeInstanceOf(UntrustedOriginError);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchInit(fetchMock).redirect).toBe('manual');
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://mail.example.test/jmap');
  });

  it('follows a trusted POST redirect manually while preserving the body', async () => {
    const client = newClient();
    vi.spyOn(client, 'getSession').mockResolvedValue(ACCOUNT_SESSION as never);
    const fetchMock = vi.fn(async (url: string | URL, _init?: RequestInit) => {
      if (String(url).endsWith('/jmap')) {
        return new Response('', {
          status: 307,
          headers: { Location: '/jmap-v2' },
        });
      }
      return jsonResponse({
        methodResponses: [['Mailbox/get', { list: [] }, '0']],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await client.request([
      ['Mailbox/get', { accountId: 'account-1' }, '0'],
    ]);

    expect(response.methodResponses[0]?.[0]).toBe('Mailbox/get');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstOptions = fetchInit(fetchMock, 0);
    const secondOptions = fetchInit(fetchMock, 1);
    expect(firstOptions.redirect).toBe('manual');
    expect(secondOptions.redirect).toBe('manual');
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe('https://mail.example.test/jmap-v2');
    expect(secondOptions.method).toBe('POST');
    expect(secondOptions.body).toBe(firstOptions.body);
  });

  it('refuses a blob download redirect outside the allowlist', async () => {
    const client = newClient();
    vi.spyOn(client, 'getSession').mockResolvedValue(ACCOUNT_SESSION as never);
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) =>
      new Response('', {
        status: 302,
        headers: { Location: 'https://evil.example.test/blob' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(client.downloadBlob('blob-1', 'account-1', { name: 'a.pdf' })).rejects.toBeInstanceOf(
      UntrustedOriginError
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchInit(fetchMock).redirect).toBe('manual');
  });

  it('refuses a blob upload redirect outside the allowlist before posting content there', async () => {
    const client = newClient();
    vi.spyOn(client, 'getSession').mockResolvedValue(ACCOUNT_SESSION as never);
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) =>
      new Response('', {
        status: 308,
        headers: { Location: 'https://evil.example.test/upload' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      client.uploadBlob(Buffer.from('secret message'), 'account-1', 'message/rfc822')
    ).rejects.toBeInstanceOf(UntrustedOriginError);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchInit(fetchMock).redirect).toBe('manual');
  });
});

describe('JMAP event source redirects and response handling', () => {
  it('follows a trusted same-origin redirect of the event source', async () => {
    const client = newClient();
    vi.spyOn(client, 'getSession').mockResolvedValue(ACCOUNT_SESSION as never);
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes('/jmap/events/')) {
        return new Response('', {
          status: 302,
          headers: { Location: '/jmap/events-v2/?types=Email' },
        });
      }
      if (String(url).includes('/jmap/events-v2/')) {
        return new Response('event: state\ndata: {}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response('unexpected request', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await client.openEventSource();

    expect(response?.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://mail.example.test/jmap/events-v2/?types=Email'
    );
    expect(fetchInit(fetchMock, 0).redirect).toBe('manual');
  });

  it('rejects an event source redirect outside the trusted origins', async () => {
    const client = newClient();
    vi.spyOn(client, 'getSession').mockResolvedValue(ACCOUNT_SESSION as never);
    let cancelled = false;
    const fetchMock = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, {
        status: 302,
        headers: { Location: 'https://evil.example.test/events' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(client.openEventSource()).rejects.toBeInstanceOf(UntrustedOriginError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
  });

  it('cancels the response body when the event source answers with an error status', async () => {
    const client = newClient();
    vi.spyOn(client, 'getSession').mockResolvedValue(ACCOUNT_SESSION as never);
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 500, statusText: 'Server Error' }))
    );

    await expect(client.openEventSource()).rejects.toThrow(/500/);
    expect(cancelled).toBe(true);
  });

  it.each([401, 403])('preserves HTTP %i from event source and blob upload', async (status) => {
    const client = newClient();
    vi.spyOn(client, 'getSession').mockResolvedValue(ACCOUNT_SESSION as never);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })));

    await expect(client.openEventSource()).rejects.toMatchObject({ status });
    await expect(client.uploadBlob(Buffer.from('data'))).rejects.toMatchObject({ status });
  });

  it('cancels the response body when the event source is not a text event stream', async () => {
    const client = newClient();
    vi.spyOn(client, 'getSession').mockResolvedValue(ACCOUNT_SESSION as never);
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(body, {
            status: 200,
            headers: { 'Content-Type': 'application/json; note=text/event-stream' },
          })
      )
    );

    await expect(client.openEventSource()).rejects.toThrow(/content-type/i);
    expect(cancelled).toBe(true);
  });
});

describe('JMAP event source opening timeout', () => {
  it('aborts a hung event source connection', async () => {
    vi.useFakeTimers();
    const client = newClient();
    vi.spyOn(client, 'getSession').mockResolvedValue({
      ...ACCOUNT_SESSION,
      eventSourceUrl: 'https://mail.example.test/jmap/events/?types={types}',
    } as never);
    const fetchMock = vi.fn(
      (_url: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const expectation = expect(client.openEventSource()).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(SSE_OPEN_TIMEOUT_MS);
    await expectation;

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
