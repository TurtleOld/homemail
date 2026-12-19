/** The provider builds JMAP clients from stored OAuth tokens only. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hasValidToken: vi.fn(),
  handleJMAPRequest: vi.fn(),
  oauthConfigs: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/oauth-jmap-client', () => ({
  OAuthJMAPClient: class {
    constructor(config: Record<string, unknown>) {
      mocks.oauthConfigs.push(config);
    }
    hasValidToken = mocks.hasValidToken;
    handleJMAPRequest = mocks.handleJMAPRequest;
  },
}));

vi.mock('@/lib/storage', () => ({
  readStorage: vi.fn(),
  writeStorage: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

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
  const { StalwartJMAPProvider } = await import('@/providers/stalwart-jmap/stalwart-provider');
  return StalwartJMAPProvider;
}

describe('StalwartJMAPProvider authentication', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.oauthConfigs.length = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses an account that has no OAuth token', async () => {
    mocks.hasValidToken.mockResolvedValue(false);
    const StalwartJMAPProvider = await loadProvider();
    const { OAuthReauthorizationRequiredError } = await import('@/lib/oauth-errors');

    await expect(
      new StalwartJMAPProvider().getAccount('user@example.test')
    ).rejects.toBeInstanceOf(OAuthReauthorizationRequiredError);
    expect(mocks.handleJMAPRequest).not.toHaveBeenCalled();
  });

  it('resolves OAuth discovery through the shared resolver for a public stalwart host', async () => {
    vi.stubEnv('STALWART_BASE_URL', 'https://stalwart.example.com');
    vi.stubEnv('STALWART_PUBLIC_URL', 'https://mail.example.test');
    vi.stubEnv('OAUTH_DISCOVERY_URL', '');
    mocks.hasValidToken.mockResolvedValue(true);
    mocks.handleJMAPRequest.mockImplementation(
      async (requestFn: (client: unknown) => Promise<unknown>) =>
        requestFn({
          getSession: async () => ({
            primaryAccounts: { mail: 'user@example.test' },
            accounts: { 'user@example.test': { id: 'user@example.test', name: 'user@example.test' } },
          }),
        })
    );
    const StalwartJMAPProvider = await loadProvider();

    await expect(new StalwartJMAPProvider().getAccount('user@example.test')).resolves.toEqual({
      id: 'user@example.test',
      email: 'user@example.test',
      displayName: 'user@example.test',
    });
    expect(mocks.oauthConfigs[0]).toMatchObject({
      discoveryUrl: 'https://mail.example.test/.well-known/oauth-authorization-server',
    });
  });

  it('uses the shared discovery candidate order for an explicit public stalwart host', async () => {
    vi.stubEnv(
      'OAUTH_DISCOVERY_URL',
      'https://stalwart.example.com/.well-known/oauth-authorization-server'
    );
    vi.stubEnv('STALWART_BASE_URL', 'http://stalwart:8080');
    vi.stubEnv('STALWART_PUBLIC_URL', 'https://mail.example.test');
    mocks.hasValidToken.mockResolvedValue(true);
    mocks.handleJMAPRequest.mockImplementation(
      async (requestFn: (client: unknown) => Promise<unknown>) =>
        requestFn({
          getSession: async () => ({
            primaryAccounts: { mail: 'user@example.test' },
            accounts: { 'user@example.test': { id: 'user@example.test', name: 'user@example.test' } },
          }),
        })
    );
    const StalwartJMAPProvider = await loadProvider();

    await expect(new StalwartJMAPProvider().getAccount('user@example.test')).resolves.toEqual({
      id: 'user@example.test',
      email: 'user@example.test',
      displayName: 'user@example.test',
    });
    expect(mocks.oauthConfigs[0]).toMatchObject({
      discoveryUrl: 'https://stalwart.example.com/.well-known/oauth-authorization-server',
      discoveryUrls: [
        'https://stalwart.example.com/.well-known/oauth-authorization-server',
        'http://stalwart:8080/.well-known/oauth-authorization-server',
        'https://mail.example.test/.well-known/oauth-authorization-server',
      ],
    });
  });

  it('serves the account through the OAuth client', async () => {
    mocks.hasValidToken.mockResolvedValue(true);
    mocks.handleJMAPRequest.mockImplementation(
      async (requestFn: (client: unknown) => Promise<unknown>) =>
        requestFn({
          getSession: async () => ({
            primaryAccounts: { mail: 'user@example.test' },
            accounts: { 'user@example.test': { id: 'user@example.test', name: 'user@example.test' } },
          }),
        })
    );
    const StalwartJMAPProvider = await loadProvider();

    await expect(new StalwartJMAPProvider().getAccount('user@example.test')).resolves.toEqual({
      id: 'user@example.test',
      email: 'user@example.test',
      displayName: 'user@example.test',
    });
    expect(mocks.oauthConfigs).toEqual([
      expect.objectContaining({ clientId: 'mailclient', accountId: 'user@example.test' }),
    ]);
  });
});
