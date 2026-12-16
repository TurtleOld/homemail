import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '../../app/api/mobile/ntfy/poll/route';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';
import { derivePushTopic } from '@/lib/push-topic';
import { OAuthDiscovery } from '@/lib/oauth-discovery';

vi.mock('@/providers/stalwart-jmap/jmap-client', () => ({
  JMAPClient: vi.fn(),
}));

/**
 * Builds a poll request for one account topic.
 *
 * Args:
 *   accountId: Account whose topic the client polls.
 *   token: Bearer token of the mobile client, omitted for unauthenticated calls.
 *
 * Returns:
 *   The request the mobile client sends to the poll proxy.
 */
function pollRequest(accountId: string, token?: string): NextRequest {
  const topic = derivePushTopic(accountId);
  return new NextRequest(`https://app.example.test/api/mobile/ntfy/poll?topic=${topic}&since=latest`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

const DISCOVERY = {
  issuer: 'https://mail.example.test',
  device_authorization_endpoint: 'https://mail.example.test/oauth/device',
  token_endpoint: 'https://mail.example.test/oauth/token',
  introspection_endpoint: 'https://mail.example.test/oauth/introspect',
};

/**
 * Builds a JSON response the stubbed discovery and token endpoints return.
 *
 * Args:
 *   body: Payload to serialize.
 *   status: HTTP status of the response.
 *
 * Returns:
 *   The response object.
 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('mobile ntfy poll route', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    process.env = {
      ...originalEnv,
      STALWART_BASE_URL: 'https://mail.example.test',
      OAUTH_DISCOVERY_URL: 'https://mail.example.test/.well-known/oauth-authorization-server',
      OAUTH_CLIENT_ID: 'homemail-mobile',
      NTFY_URL: 'https://ntfy.example.test',
      NTFY_TOKEN: 'server-only-ntfy-token',
      NTFY_TOPIC_PATTERN: 'homemail-user-{accountId}',
    };
    global.fetch = vi.fn();
  });

  afterEach(() => {
    new OAuthDiscovery(
      'https://mail.example.test/.well-known/oauth-authorization-server'
    ).clearCache();
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it('returns 401 when Authorization bearer token is missing', async () => {
    const response = await GET(pollRequest('user@example.com'));

    expect(response.status).toBe(401);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('returns 403 when the token belongs to another account', async () => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse(DISCOVERY))
      .mockResolvedValueOnce(jsonResponse({ active: true, account_id: 'actual-account@example.com' }));

    const response = await GET(pollRequest('other-account@example.com', 'valid-oauth-token'));

    expect(response.status).toBe(403);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(await response.json())).not.toContain(process.env.NTFY_TOKEN);
  });

  it('returns 403 for a topic that belongs to no account', async () => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse(DISCOVERY))
      .mockResolvedValueOnce(jsonResponse({ active: true, account_id: 'user@example.com' }));

    const response = await GET(
      new NextRequest('https://app.example.test/api/mobile/ntfy/poll?topic=not-a-topic&since=latest', {
        headers: { Authorization: 'Bearer valid-oauth-token' },
      })
    );

    expect(response.status).toBe(403);
  });

  it('does not fall back to JMAP bearer validation by default when introspection is unavailable', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(
      jsonResponse({
        issuer: DISCOVERY.issuer,
        device_authorization_endpoint: DISCOVERY.device_authorization_endpoint,
        token_endpoint: DISCOVERY.token_endpoint,
      })
    );

    const response = await GET(pollRequest('user@example.com', 'valid-oauth-token'));

    expect(response.status).toBe(403);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('treats a rejected introspection request as unavailable and denies by default', async () => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse(DISCOVERY))
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));

    const response = await GET(pollRequest('user@example.com', 'valid-oauth-token'));

    expect(response.status).toBe(403);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('falls back to JMAP validation when introspection is rejected and the fallback is enabled', async () => {
    process.env.MOBILE_NTFY_ALLOW_JMAP_TOKEN_VALIDATION = 'true';

    const ntfyBody = '{"id":"msg-1","event":"message","message":"hello"}\n';
    vi.mocked(JMAPClient).mockImplementation(function () {
      return {
        getSession: vi.fn().mockResolvedValue({
          accounts: { 'user@example.com': {} },
          primaryAccounts: { mail: 'user@example.com' },
        }),
      } as unknown as JMAPClient;
    });

    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse(DISCOVERY))
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(ntfyBody, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
        })
      );

    const response = await GET(pollRequest('user@example.com', 'valid-oauth-token'));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(ntfyBody);
  });

  it('authorizes the verbatim topic of an Android JMAP account id', async () => {
    const ntfyBody = '{"id":"msg-1","event":"message","message":"hello"}\n';

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(DISCOVERY))
        .mockResolvedValueOnce(jsonResponse({ active: true, account_id: 'acc-1' }))
        .mockResolvedValueOnce(
          new Response(ntfyBody, {
            status: 200,
            headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
          })
        )
    );

    const response = await GET(pollRequest('acc-1', 'valid-oauth-token'));

    expect(response.status).toBe(200);
    expect(global.fetch).toHaveBeenNthCalledWith(
      3,
      'https://ntfy.example.test/homemail-user-acc-1/json?poll=1&since=latest',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('keeps accounts apart when the configured pattern has no placeholder', async () => {
    process.env.NTFY_TOPIC_PATTERN = 'shared';

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(DISCOVERY))
        .mockResolvedValueOnce(jsonResponse({ active: true, account_id: 'first@example.com' }))
    );

    const response = await GET(pollRequest('second@example.com', 'valid-oauth-token'));

    expect(response.status).toBe(403);
  });

  it('proxies ntfy polling of the derived topic with the server-side token', async () => {
    const ntfyBody = '{"id":"msg-1","event":"message","message":"hello"}\n';
    const topic = derivePushTopic('user@example.com');

    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse(DISCOVERY))
      .mockResolvedValueOnce(jsonResponse({ active: true, account_id: 'user@example.com' }))
      .mockResolvedValueOnce(
        new Response(ntfyBody, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
        })
      );

    const response = await GET(pollRequest('user@example.com', 'valid-oauth-token'));

    expect(response.status).toBe(200);
    const responseBody = await response.text();
    expect(responseBody).toBe(ntfyBody);

    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(global.fetch).toHaveBeenNthCalledWith(
      3,
      `https://ntfy.example.test/${topic}/json?poll=1&since=latest`,
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer server-only-ntfy-token',
        }),
      })
    );
    expect(responseBody).not.toContain(process.env.NTFY_TOKEN);
  });

  it('gives discovery, introspection and ntfy requests explicit timeouts', async () => {
    const ntfyBody = '{"id":"msg-1","event":"message","message":"hello"}\n';
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(DISCOVERY))
      .mockResolvedValueOnce(jsonResponse({ active: true, account_id: 'user@example.com' }))
      .mockResolvedValueOnce(
        new Response(ntfyBody, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(pollRequest('user@example.com', 'valid-oauth-token'));

    expect(response.status).toBe(200);
    for (const call of fetchMock.mock.calls) {
      expect((call[1] as RequestInit | undefined)?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
  });

});
