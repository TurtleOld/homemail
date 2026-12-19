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

  it('keeps an explicit discovery URL whose host contains example.com as a subdomain', () => {
    const explicit = 'https://stalwart.example.com/.well-known/oauth-authorization-server';
    expect(
      resolveOAuthDiscoveryUrls({
        OAUTH_DISCOVERY_URL: explicit,
        STALWART_BASE_URL: 'http://stalwart:8080',
        STALWART_PUBLIC_URL: 'https://mail.example.test',
      })[0]
    ).toBe(explicit);
  });

  it('ignores the placeholder host shipped in the example env file', () => {
    expect(
      resolveOAuthDiscoveryUrls({
        OAUTH_DISCOVERY_URL: 'https://example.com/.well-known/oauth-authorization-server',
        STALWART_PUBLIC_URL: 'https://mail.example.test',
      })[0]
    ).toBe(PUBLIC_WELL_KNOWN);
  });

  it('treats a public FQDN containing stalwart as public', () => {
    expect(
      resolveOAuthDiscoveryUrls({
        STALWART_BASE_URL: 'https://stalwart.example.com',
        STALWART_PUBLIC_URL: 'https://mail.example.test',
      })
    ).toEqual([PUBLIC_WELL_KNOWN]);
  });

  it('recognizes an IPv6 base URL as internal', () => {
    expect(
      resolveOAuthDiscoveryUrls({
        STALWART_BASE_URL: 'http://[::1]:8080',
        STALWART_PUBLIC_URL: 'https://mail.example.test',
      })
    ).toEqual([
      'http://[::1]:8080/.well-known/oauth-authorization-server',
      PUBLIC_WELL_KNOWN,
    ]);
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
    new OAuthDiscovery(INTERNAL_WELL_KNOWN).clearCache();
  });

  afterEach(() => {
    new OAuthDiscovery(INTERNAL_WELL_KNOWN).clearCache();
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

  it('keeps a public endpoint whose host contains stalwart unchanged', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          issuer: 'https://stalwart.example.com',
          token_endpoint: 'https://stalwart.example.com/token',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const endpoints = await new OAuthDiscovery(INTERNAL_WELL_KNOWN).discover();

    expect(endpoints.issuer).toBe('https://stalwart.example.com');
    expect(endpoints.token_endpoint).toBe('https://stalwart.example.com/token');
  });

  it('clears the internal port when the public URL is HTTP without a port', async () => {
    process.env.STALWART_PUBLIC_URL = 'http://mail.example.test';
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          issuer: 'http://stalwart:8080',
          token_endpoint: 'http://stalwart:8080/token',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const endpoints = await new OAuthDiscovery(INTERNAL_WELL_KNOWN).discover();

    expect(endpoints.token_endpoint).toBe('http://mail.example.test/token');
  });

  it('normalizes internal IPv6 endpoints and supports a public IPv6 URL', async () => {
    process.env.STALWART_PUBLIC_URL = 'http://[2001:db8::1]:8443';
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          issuer: 'http://[::1]:8080',
          token_endpoint: 'http://[::1]:8080/token',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const endpoints = await new OAuthDiscovery(INTERNAL_WELL_KNOWN).discover();

    expect(endpoints.token_endpoint).toBe('http://[2001:db8::1]:8443/token');
  });
});
