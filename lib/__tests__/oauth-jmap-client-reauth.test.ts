/**
 * A JMAP 401 is retried once through a token refresh. Only a token that stays
 * rejected — or a refresh the server refuses outright — is a reauthorization;
 * transient failures must reach the caller as they are.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getToken: vi.fn(),
  saveRefreshedToken: vi.fn(),
  discover: vi.fn(),
}));

vi.mock('@/lib/oauth-discovery', () => ({
  OAuthDiscovery: class {
    discover = mocks.discover;
  },
}));

vi.mock('@/lib/oauth-token-store', () => ({
  withAccountTokenLock: async (_accountId: string, fn: () => Promise<unknown>): Promise<unknown> => fn(),
  OAuthTokenStore: class {
    getToken = mocks.getToken;
    saveRefreshedToken = mocks.saveRefreshedToken;
  },
}));

vi.mock('@/providers/stalwart-jmap/jmap-client', () => ({
  JMAPClient: class {},
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const STALE_TOKEN = {
  accessToken: 'stale-token',
  refreshToken: 'refresh-token',
  tokenType: 'Bearer',
  expiresAt: Date.now() + 3_600_000,
};

describe('OAuthJMAPClient.handleJMAPRequest', () => {
  let originalFetch: typeof fetch;
  let OAuthJMAPClient: typeof import('@/lib/oauth-jmap-client').OAuthJMAPClient;
  let OAuthReauthorizationRequiredError: typeof import('@/lib/oauth-errors').OAuthReauthorizationRequiredError;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.resetModules();
    originalFetch = globalThis.fetch;
    mocks.getToken.mockResolvedValue(STALE_TOKEN);
    mocks.discover.mockResolvedValue({ token_endpoint: 'https://idp.example.test/token' });
    mocks.saveRefreshedToken.mockImplementation(async (accountId: string, _previous: unknown, next: object) => ({
      accountId,
      ...next,
      issuedAt: Date.now(),
    }));
    ({ OAuthJMAPClient } = await import('@/lib/oauth-jmap-client'));
    ({ OAuthReauthorizationRequiredError } = await import('@/lib/oauth-errors'));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** Point the token endpoint at a response with the given status and body. */
  function tokenEndpointReturns(status: number, body: object): void {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify(body), { status })
    ) as unknown as typeof fetch;
  }

  /** Build a client bound to its own account so refresh caches cannot leak between tests. */
  function makeClient(accountId: string): InstanceType<typeof OAuthJMAPClient> {
    return new OAuthJMAPClient({
      discoveryUrl: 'https://idp.example.test/.well-known/oauth-authorization-server',
      clientId: 'client-1',
      baseUrl: 'https://stalwart.example.test',
      accountId,
    });
  }

  it('retries once after a refresh when the server rejects an expired token', async () => {
    tokenEndpointReturns(200, { access_token: 'new-token', refresh_token: 'refresh-2', expires_in: 3600 });
    const requestFn = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('JMAP discovery failed: 401 Unauthorized'), { status: 401 }))
      .mockResolvedValueOnce('ok');

    await expect(makeClient('account-retry').handleJMAPRequest(requestFn)).resolves.toBe('ok');

    expect(requestFn).toHaveBeenCalledTimes(2);
    expect(mocks.saveRefreshedToken).toHaveBeenCalledTimes(1);
  });

  it('reports reauthorization when the refresh token is refused for good', async () => {
    tokenEndpointReturns(400, { error: 'invalid_grant' });
    const requestFn = vi.fn().mockRejectedValue(Object.assign(new Error('JMAP discovery failed: 401 Unauthorized'), { status: 401 }));

    await expect(makeClient('account-terminal').handleJMAPRequest(requestFn)).rejects.toBeInstanceOf(
      OAuthReauthorizationRequiredError
    );
    expect(requestFn).toHaveBeenCalledTimes(1);
  });

  it('reports reauthorization when the refreshed token is rejected too', async () => {
    tokenEndpointReturns(200, { access_token: 'new-token', refresh_token: 'refresh-2', expires_in: 3600 });
    const requestFn = vi.fn().mockRejectedValue(Object.assign(new Error('JMAP discovery failed: 401 Unauthorized'), { status: 401 }));

    await expect(makeClient('account-still-rejected').handleJMAPRequest(requestFn)).rejects.toBeInstanceOf(
      OAuthReauthorizationRequiredError
    );
    expect(requestFn).toHaveBeenCalledTimes(2);
  });

  it('reports reauthorization when the account holds no refresh token', async () => {
    mocks.getToken.mockResolvedValue({ ...STALE_TOKEN, refreshToken: undefined });
    const requestFn = vi.fn().mockRejectedValue(Object.assign(new Error('JMAP discovery failed: 401 Unauthorized'), { status: 401 }));

    await expect(makeClient('account-no-refresh').handleJMAPRequest(requestFn)).rejects.toBeInstanceOf(
      OAuthReauthorizationRequiredError
    );
  });

  it('lets a transient token-endpoint failure through without ending the session', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const requestFn = vi.fn().mockRejectedValue(Object.assign(new Error('JMAP discovery failed: 401 Unauthorized'), { status: 401 }));

    const failure = await makeClient('account-network')
      .handleJMAPRequest(requestFn)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).not.toBeInstanceOf(OAuthReauthorizationRequiredError);
  });

  it('does not refresh when malformed JSON mentions Unauthorized', async () => {
    const failure = new SyntaxError('Unexpected token U in JSON at position 0: Unauthorized');
    const requestFn = vi.fn().mockRejectedValue(failure);

    await expect(makeClient('account-malformed').handleJMAPRequest(requestFn)).rejects.toBe(failure);
    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(mocks.saveRefreshedToken).not.toHaveBeenCalled();
  });

  it('leaves a server error untouched and does not refresh', async () => {
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
    const failure = new Error('JMAP discovery failed: 503 Service Unavailable');
    const requestFn = vi.fn().mockRejectedValue(failure);

    await expect(makeClient('account-503').handleJMAPRequest(requestFn)).rejects.toBe(failure);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
