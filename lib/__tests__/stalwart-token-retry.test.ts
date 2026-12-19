/**
 * Token recovery of the Stalwart JMAP provider.
 *
 * The stored expiry of an access token is only a claim: a token revoked, or
 * expired earlier than recorded, fails on the server. Every JMAP call of the
 * provider therefore goes through the OAuth client, which refreshes the token
 * once and repeats the call; a credential that stays rejected becomes a
 * reauthorization, while a server or network failure is left as it came.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface StoredTokenRecord {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt?: number;
}

const mocks = vi.hoisted(() => ({
  store: { token: null as StoredTokenRecord | null },
  sessionCalls: [] as string[],
  identityCalls: [] as string[],
  sendEmailCalls: [] as string[],
  createAndSendEmailCalls: [] as string[],
  session: (_accessToken: string): Promise<unknown> => Promise.resolve(undefined),
  identities: (_accessToken: string): Promise<Array<{ id: string; email: string }>> =>
    Promise.resolve([]),
  sendEmail: (_accessToken: string): Promise<string> => Promise.resolve('submission-1'),
  createAndSendEmail: (_accessToken: string): Promise<string> => Promise.resolve('email-1'),
  discoveryUrls: [] as string[],
  failingDiscoveryUrls: new Set<string>(),
}));

vi.mock('@/lib/oauth-discovery', () => ({
  /**
   * Discovery stub that records candidate URLs and can fail selected ones.
   */
  OAuthDiscovery: class {
    private readonly discoveryUrl: string;

    /**
     * Creates a discovery stub bound to one metadata URL.
     *
     * Args:
     *   discoveryUrl: Metadata URL the client would fetch.
     */
    constructor(discoveryUrl: string) {
      this.discoveryUrl = discoveryUrl;
    }

    /**
     * Returns minimal token endpoint metadata unless this candidate fails.
     *
     * Returns:
     *   Discovery document with the token endpoint.
     *
     * Raises:
     *   Error: This candidate URL is configured to fail.
     */
    async discover() {
      mocks.discoveryUrls.push(this.discoveryUrl);
      if (mocks.failingDiscoveryUrls.has(this.discoveryUrl)) {
        throw new Error(`Discovery unreachable: ${this.discoveryUrl}`);
      }
      return { token_endpoint: 'https://idp.example.test/token' };
    }
  },
}));

vi.mock('@/lib/oauth-token-store', () => ({
  withAccountTokenLock: async (_accountId: string, run: () => Promise<unknown>): Promise<unknown> =>
    run(),
  OAuthTokenStore: class {
    async getToken() {
      return mocks.store.token;
    }

    async hasValidToken() {
      return mocks.store.token !== null;
    }

    async saveRefreshedToken(
      _accountId: string,
      previous: StoredTokenRecord,
      next: StoredTokenRecord
    ) {
      if (mocks.store.token?.accessToken !== previous.accessToken) return null;
      mocks.store.token = next;
      return next;
    }
  },
}));

// The JMAP client is replaced so the test controls which access token the
// server accepts; the retry logic under test lives in the provider and the
// real OAuth client.
vi.mock('@/providers/stalwart-jmap/jmap-client', () => ({
  JMAPClient: class {
    private readonly accessToken: string;

    constructor(_baseUrl: string, accessToken: string, _accountId: string) {
      this.accessToken = accessToken;
    }

    async getSession() {
      mocks.sessionCalls.push(this.accessToken);
      return mocks.session(this.accessToken);
    }

    async getIdentities() {
      mocks.identityCalls.push(this.accessToken);
      return mocks.identities(this.accessToken);
    }

    async getMailboxes() {
      return [
        { id: 'drafts-1', role: 'drafts' },
        { id: 'sent-1', role: 'sent' },
      ];
    }

    async getEmailSubmission() {
      return {
        id: 'sub-1',
        emailId: 'email-1',
        identityId: 'identity-1',
        sendAt: '2026-12-20T10:00:00Z',
        undoStatus: 'pending',
      };
    }

    async cancelEmailSubmission() {}

    async setEmailFlags() {}

    async sendEmail() {
      mocks.sendEmailCalls.push(this.accessToken);
      return mocks.sendEmail(this.accessToken);
    }

    async createAndSendEmail() {
      mocks.createAndSendEmailCalls.push(this.accessToken);
      return mocks.createAndSendEmail(this.accessToken);
    }
  },
}));

vi.mock('@/lib/storage', () => ({
  readStorage: vi.fn(),
  writeStorage: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  accounts: { 'jmap-account': { id: 'jmap-account', name: 'user@example.test' } },
};

const STALE_TOKEN: StoredTokenRecord = {
  accessToken: 'stale-token',
  refreshToken: 'refresh-token',
  tokenType: 'Bearer',
  expiresAt: Date.now() + 3_600_000,
};

/**
 * Import the provider with an OAuth client id configured.
 *
 * The configuration is read when the module loads, so every test imports a
 * fresh copy.
 *
 * Returns:
 *   The provider class, ready to construct.
 */
async function loadProvider(): Promise<
  typeof import('@/providers/stalwart-jmap/stalwart-provider').StalwartJMAPProvider
> {
  vi.resetModules();
  vi.stubEnv('OAUTH_CLIENT_ID', 'mailclient');
  vi.stubEnv('OAUTH_DISCOVERY_URL', 'http://127.0.0.1:8080/.well-known/oauth-authorization-server');
  const { StalwartJMAPProvider } = await import('@/providers/stalwart-jmap/stalwart-provider');
  return StalwartJMAPProvider;
}

/**
 * Point the token endpoint at a response with the given status and body.
 *
 * Args:
 *   status: HTTP status of the token endpoint.
 *   body: JSON body the endpoint answers with.
 */
function tokenEndpointReturns(status: number, body: object): void {
  globalThis.fetch = vi.fn(
    async () => new Response(JSON.stringify(body), { status })
  ) as unknown as typeof fetch;
}

/**
 * Calls a provider method and returns whatever it rejected with.
 *
 * Args:
 *   run: Method call to perform.
 *
 * Returns:
 *   The rejection value.
 */
async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => {
      throw new Error('the call resolved although the server rejected the token');
    },
    (error: unknown) => error
  );
}

describe('StalwartJMAPProvider token recovery', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    vi.resetAllMocks();
    originalFetch = globalThis.fetch;
    mocks.store.token = { ...STALE_TOKEN };
    mocks.sessionCalls.length = 0;
    mocks.identityCalls.length = 0;
    mocks.sendEmailCalls.length = 0;
    mocks.createAndSendEmailCalls.length = 0;
    mocks.session = () => Promise.resolve(SESSION);
    mocks.identities = async () => [];
    mocks.sendEmail = async () => 'submission-1';
    mocks.createAndSendEmail = async () => 'email-1';
    mocks.discoveryUrls.length = 0;
    mocks.failingDiscoveryUrls.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  it('refreshes the token through the next discovery candidate when the first is unreachable', async () => {
    const firstDiscoveryUrl = 'http://127.0.0.1:8080/.well-known/oauth-authorization-server';
    const fallbackDiscoveryUrl = 'http://stalwart:8080/.well-known/oauth-authorization-server';
    mocks.failingDiscoveryUrls.add(firstDiscoveryUrl);
    tokenEndpointReturns(200, {
      access_token: 'fresh-token',
      refresh_token: 'refresh-2',
      expires_in: 3600,
    });
    mocks.identities = async (accessToken) => {
      if (accessToken === 'stale-token') {
        throw Object.assign(new Error('JMAP request failed: 401'), { status: 401 });
      }
      return [{ id: 'identity-1', email: 'alias@example.test' }];
    };
    const StalwartJMAPProvider = await loadProvider();

    await expect(
      new StalwartJMAPProvider().getIdentityEmails('user@example.test')
    ).resolves.toEqual(['alias@example.test']);

    expect(mocks.discoveryUrls).toEqual([firstDiscoveryUrl, fallbackDiscoveryUrl]);
  });

  it('refreshes the token once and repeats a call the server rejected', async () => {
    tokenEndpointReturns(200, {
      access_token: 'fresh-token',
      refresh_token: 'refresh-2',
      expires_in: 3600,
    });
    mocks.identities = async (accessToken) => {
      if (accessToken === 'stale-token') {
        throw Object.assign(new Error('JMAP request failed: 401'), { status: 401 });
      }
      return [{ id: 'identity-1', email: 'alias@example.test' }];
    };
    const StalwartJMAPProvider = await loadProvider();

    await expect(
      new StalwartJMAPProvider().getIdentityEmails('user@example.test')
    ).resolves.toEqual(['alias@example.test']);

    expect(mocks.identityCalls).toEqual(['stale-token', 'fresh-token']);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('recovers a session request rejected by the server', async () => {
    tokenEndpointReturns(200, {
      access_token: 'fresh-token',
      refresh_token: 'refresh-2',
      expires_in: 3600,
    });
    mocks.session = async (accessToken) => {
      if (accessToken === 'stale-token') {
        throw Object.assign(new Error('JMAP request failed: 403'), { status: 403 });
      }
      return SESSION;
    };
    const StalwartJMAPProvider = await loadProvider();

    await expect(
      new StalwartJMAPProvider().getIdentityEmails('user@example.test')
    ).resolves.toEqual([]);

    expect(mocks.sessionCalls).toEqual(['stale-token', 'fresh-token']);
  });

  it('reports reauthorization when the refreshed token is rejected too', async () => {
    tokenEndpointReturns(200, {
      access_token: 'fresh-token',
      refresh_token: 'refresh-2',
      expires_in: 3600,
    });
    mocks.identities = async () => {
      throw Object.assign(new Error('JMAP request failed: 401'), { status: 401 });
    };
    const StalwartJMAPProvider = await loadProvider();
    const { OAuthReauthorizationRequiredError } = await import('@/lib/oauth-errors');

    const failure = await failureOf(() =>
      new StalwartJMAPProvider().getIdentityEmails('user@example.test')
    );

    expect(failure).toBeInstanceOf(OAuthReauthorizationRequiredError);
    expect(mocks.identityCalls).toHaveLength(2);
  });

  it('reports reauthorization when the refresh token is refused for good', async () => {
    tokenEndpointReturns(400, { error: 'invalid_grant' });
    mocks.identities = async () => {
      throw Object.assign(new Error('JMAP request failed: 401'), { status: 401 });
    };
    const StalwartJMAPProvider = await loadProvider();
    const { OAuthReauthorizationRequiredError } = await import('@/lib/oauth-errors');

    const failure = await failureOf(() =>
      new StalwartJMAPProvider().getIdentityEmails('user@example.test')
    );

    expect(failure).toBeInstanceOf(OAuthReauthorizationRequiredError);
    expect(mocks.identityCalls).toHaveLength(1);
  });

  it('refreshes the token and retries when an immediate send is rejected with 401', async () => {
    tokenEndpointReturns(200, {
      access_token: 'fresh-token',
      refresh_token: 'refresh-2',
      expires_in: 3600,
    });
    mocks.sendEmail = async (accessToken) => {
      if (accessToken === 'stale-token') {
        throw Object.assign(new Error('JMAP request failed: 401'), { status: 401 });
      }
      return 'submission-2';
    };
    const StalwartJMAPProvider = await loadProvider();

    await expect(
      new StalwartJMAPProvider().sendScheduledSubmissionNow('user@example.test', 'sub-1')
    ).resolves.toBe('email-1');
    expect(mocks.sendEmailCalls).toEqual(['stale-token', 'fresh-token']);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('refreshes the token and retries when an email send is rejected with 401', async () => {
    tokenEndpointReturns(200, {
      access_token: 'fresh-token',
      refresh_token: 'refresh-2',
      expires_in: 3600,
    });
    mocks.createAndSendEmail = async (accessToken) => {
      if (accessToken === 'stale-token') {
        throw Object.assign(new Error('JMAP request failed: 401'), { status: 401 });
      }
      return 'email-9';
    };
    const StalwartJMAPProvider = await loadProvider();

    await expect(
      new StalwartJMAPProvider().sendMessage('user@example.test', {
        to: ['recipient@example.test'],
        subject: 'Hello',
        html: '<p>Body</p>',
      })
    ).resolves.toEqual({ messageId: 'email-9' });
    expect(mocks.createAndSendEmailCalls).toEqual(['stale-token', 'fresh-token']);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('leaves a server failure untouched instead of ending the session', async () => {
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
    mocks.identities = async () => {
      throw new Error('JMAP request failed: 502 Bad Gateway');
    };
    const StalwartJMAPProvider = await loadProvider();
    const { OAuthReauthorizationRequiredError } = await import('@/lib/oauth-errors');

    const failure = await failureOf(() =>
      new StalwartJMAPProvider().getIdentityEmails('user@example.test')
    );

    expect((failure as Error).message).toBe('JMAP request failed: 502 Bad Gateway');
    expect(failure).not.toBeInstanceOf(OAuthReauthorizationRequiredError);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(mocks.identityCalls).toHaveLength(1);
  });

  it('leaves a network failure untouched instead of ending the session', async () => {
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
    mocks.identities = async () => {
      throw new TypeError('fetch failed');
    };
    const StalwartJMAPProvider = await loadProvider();
    const { OAuthReauthorizationRequiredError } = await import('@/lib/oauth-errors');

    const failure = await failureOf(() =>
      new StalwartJMAPProvider().getIdentityEmails('user@example.test')
    );

    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).not.toBeInstanceOf(OAuthReauthorizationRequiredError);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
