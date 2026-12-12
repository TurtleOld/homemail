/**
 * Resolution of the OAuth discovery URL, shared by authorize, callback and
 * logout, plus the endpoint normalization the discovery response goes through.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OAuthDiscovery, resolveOAuthDiscoveryUrls } from '@/lib/oauth-discovery';

const PUBLIC_WELL_KNOWN = 'https://mail.example.test/.well-known/oauth-authorization-server';
const INTERNAL_WELL_KNOWN = 'http://stalwart:8080/.well-known/oauth-authorization-server';

describe('resolveOAuthDiscoveryUrls', () => {
  it('prefers the explicitly configured discovery URL', () => {
    expect(
      resolveOAuthDiscoveryUrls({
        OAUTH_DISCOVERY_URL: 'https://idp.example.test/metadata',
        STALWART_BASE_URL: 'http://stalwart:8080',
        STALWART_PUBLIC_URL: 'https://mail.example.test',
      })
    ).toEqual([
      'https://idp.example.test/metadata',
      INTERNAL_WELL_KNOWN,
      PUBLIC_WELL_KNOWN,
    ]);
  });

  it('does not turn an unset base URL into a well-known path on "undefined"', () => {
    const urls = resolveOAuthDiscoveryUrls({ STALWART_PUBLIC_URL: 'https://mail.example.test' });

    expect(urls).toEqual([PUBLIC_WELL_KNOWN]);
    expect(urls.join(' ')).not.toContain('undefined');
  });

  it('returns nothing when no base URL is configured at all', () => {
    expect(resolveOAuthDiscoveryUrls({})).toEqual([]);
  });

  it('uses the internal well-known document for an internal base URL', () => {
    expect(
      resolveOAuthDiscoveryUrls({
        STALWART_BASE_URL: 'http://stalwart:8080',
        STALWART_PUBLIC_URL: 'https://mail.example.test',
      })
    ).toEqual([INTERNAL_WELL_KNOWN, PUBLIC_WELL_KNOWN]);
  });

  it('ignores the placeholder host shipped in the example env file', () => {
    expect(
      resolveOAuthDiscoveryUrls({
        OAUTH_DISCOVERY_URL: 'https://example.com/.well-known/oauth-authorization-server',
        STALWART_PUBLIC_URL: 'https://mail.example.test',
      })[0]
    ).toBe(PUBLIC_WELL_KNOWN);
  });

  it('collapses a trailing slash instead of doubling it', () => {
    expect(
      resolveOAuthDiscoveryUrls({
        OAUTH_DISCOVERY_URL: 'https://idp.example.test/.well-known/oauth-authorization-server/',
      })
    ).toEqual(['https://idp.example.test/.well-known/oauth-authorization-server']);
  });

  it('lists each candidate once when the explicit URL is also the public one', () => {
    expect(
      resolveOAuthDiscoveryUrls({
        OAUTH_DISCOVERY_URL: PUBLIC_WELL_KNOWN,
        STALWART_PUBLIC_URL: 'https://mail.example.test',
      })
    ).toEqual([PUBLIC_WELL_KNOWN]);
  });
});

describe('OAuth discovery response normalization', () => {
  const originalEnv = process.env;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    process.env = {
      ...originalEnv,
      STALWART_PUBLIC_URL: 'https://mail.example.test',
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it('normalizes the revocation endpoint like the token and introspection ones', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          issuer: 'http://stalwart:8080',
          token_endpoint: 'http://stalwart:8080/token',
          introspection_endpoint: 'http://stalwart:8080/introspect',
          revocation_endpoint: 'http://stalwart:8080/revoke',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const endpoints = await new OAuthDiscovery(INTERNAL_WELL_KNOWN).discover();

    expect(endpoints.token_endpoint).toBe('https://mail.example.test/token');
    expect(endpoints.introspection_endpoint).toBe('https://mail.example.test/introspect');
    expect(endpoints.revocation_endpoint).toBe('https://mail.example.test/revoke');
  });
});
