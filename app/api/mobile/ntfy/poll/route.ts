import { NextRequest, NextResponse } from 'next/server';
import { resolveOAuthDiscoveryUrls } from '@/lib/oauth-discovery';
import { discoverOAuthEndpoints } from '@/lib/oauth-discovery-candidates';
import { fetchOAuthEndpoint } from '@/lib/oauth-http';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';
import { logger } from '@/lib/logger';
import { getClientIp } from '@/lib/client-ip';
import { checkRateLimit } from '@/lib/rate-limit';
import { derivePushTopic } from '@/lib/push-topic';
import { SecurityLogger } from '@/lib/security-logger';

const MOBILE_NTFY_REQUEST_TIMEOUT_MS = 10_000;

type IntrospectionResponse = {
  active?: boolean;
  account_id?: string;
  accountId?: string;
  sub?: string;
  username?: string;
  email?: string;
};

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

function getBearerToken(request: NextRequest): string | null {
  const authorization = request.headers.get('authorization') || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

/**
 * Lists the identities an introspection response claims for the token holder.
 *
 * Args:
 *   introspection: Token introspection result.
 *
 * Returns:
 *   Non-empty claim values in the order the claims are trusted.
 */
function accountClaims(introspection: IntrospectionResponse): string[] {
  return [
    introspection.account_id,
    introspection.accountId,
    introspection.sub,
    introspection.username,
    introspection.email,
  ].filter((claim): claim is string => typeof claim === 'string' && claim.length > 0);
}

async function introspectAccessToken(accessToken: string): Promise<IntrospectionResponse | null> {
  const discoveryUrls = resolveOAuthDiscoveryUrls();
  if (discoveryUrls.length === 0) {
    return null;
  }

  let endpoints: Awaited<ReturnType<typeof discoverOAuthEndpoints>>['endpoints'];
  try {
    ({ endpoints } = await discoverOAuthEndpoints(discoveryUrls, {
      timeoutMs: MOBILE_NTFY_REQUEST_TIMEOUT_MS,
    }));
  } catch (error) {
    logger.warn('[mobile ntfy] OAuth discovery failed; treating introspection as unavailable', {
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  if (!endpoints.introspection_endpoint) {
    return null;
  }

  const body = new URLSearchParams({ token: accessToken });
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/x-www-form-urlencoded',
  };

  const clientId = process.env.OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.OAUTH_CLIENT_SECRET?.trim();
  if (clientId) {
    body.set('client_id', clientId);
  }
  if (clientId && clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  }

  const response = await fetchOAuthEndpoint(endpoints.introspection_endpoint, {
    method: 'POST',
    headers,
    body: body.toString(),
    signal: AbortSignal.timeout(MOBILE_NTFY_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    logger.warn('[mobile ntfy] OAuth introspection request failed; treating introspection as unavailable', {
      status: response.status,
    });
    return null;
  }

  return (await response.json()) as IntrospectionResponse;
}

/**
 * Checks whether the bearer token belongs to the account polling a topic.
 *
 * A topic carries only a digest of the account id, so authorization compares
 * the topics derived from the token's claims with the requested one instead of
 * trusting the request to name an account.
 *
 * Args:
 *   accessToken: Bearer token of the mobile client.
 *   topic: Topic the client wants to poll.
 *
 * Returns:
 *   True when one of the token's claims owns that topic.
 */
async function tokenHasJmapTopic(accessToken: string, topic: string): Promise<boolean> {
  const baseUrl = process.env.STALWART_BASE_URL || 'http://stalwart:8080';
  const client = new JMAPClient(baseUrl, accessToken, topic);
  const session = await client.getSession();
  const accountIds = Object.keys(session.accounts || {});
  const primaryAccountId = session.primaryAccounts?.mail;

  if (primaryAccountId) {
    accountIds.push(primaryAccountId);
  }

  return accountIds.some((accountId) => derivePushTopic(accountId) === topic);
}

/**
 * Validates a mobile client's token against the topic it wants to poll.
 *
 * Args:
 *   accessToken: Bearer token of the mobile client.
 *   topic: Topic the client requested.
 *
 * Returns:
 *   True when the token belongs to the account owning that topic.
 */
async function validateAccessTokenForTopic(accessToken: string, topic: string): Promise<boolean> {
  try {
    const introspection = await introspectAccessToken(accessToken);

    if (introspection) {
      if (!introspection.active) {
        return false;
      }

      const claims = accountClaims(introspection);
      if (claims.length > 0) {
        return claims.some((claim) => derivePushTopic(claim) === topic);
      }
    }

    if (process.env.MOBILE_NTFY_ALLOW_JMAP_TOKEN_VALIDATION === 'true') {
      return await tokenHasJmapTopic(accessToken, topic);
    }

    logger.warn('[mobile ntfy] OAuth introspection endpoint or account claim is unavailable; refusing JMAP bearer fallback by default');
    return false;
  } catch (error) {
    logger.warn('[mobile ntfy] access token validation failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function GET(request: NextRequest) {
  const ip = getClientIp(request);
  const rl = checkRateLimit(ip, 'mobile_ntfy_poll', request);
  if (!rl.allowed) {
    SecurityLogger.logRateLimitRejected(request, ip, 'mobile_ntfy_poll', 'rate_limit', {
      resetAt: rl.resetAt,
      blockedUntil: rl.blockedUntil,
    });
    return NextResponse.json(
      { error: 'Too many requests', resetAt: rl.resetAt, blockedUntil: rl.blockedUntil },
      { status: 429 }
    );
  }

  try {
    const accessToken = getBearerToken(request);
    if (!accessToken) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const topic = request.nextUrl.searchParams.get('topic')?.trim();
    const since = request.nextUrl.searchParams.get('since')?.trim() || 'latest';

    if (!topic) {
      return NextResponse.json({ error: 'topic is required' }, { status: 400 });
    }
    if (!since || /[\r\n]/.test(since)) {
      return NextResponse.json({ error: 'invalid since' }, { status: 400 });
    }

    const authorized = await validateAccessTokenForTopic(accessToken, topic);
    if (!authorized) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const ntfyUrl = process.env.NTFY_URL?.trim();
    const ntfyToken = process.env.NTFY_TOKEN?.trim();
    if (!ntfyUrl || !ntfyToken) {
      logger.error('[mobile ntfy] NTFY_URL or NTFY_TOKEN is not configured');
      return NextResponse.json({ error: 'Push polling is not configured' }, { status: 503 });
    }

    const upstreamUrl = new URL(`${trimTrailingSlashes(ntfyUrl)}/${encodeURIComponent(topic)}/json`);
    upstreamUrl.searchParams.set('poll', '1');
    upstreamUrl.searchParams.set('since', since);

    const upstreamResponse = await fetch(upstreamUrl.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/x-ndjson, application/json',
        Authorization: `Bearer ${ntfyToken}`,
      },
      signal: AbortSignal.timeout(MOBILE_NTFY_REQUEST_TIMEOUT_MS),
    });

    if (!upstreamResponse.ok) {
      logger.warn('[mobile ntfy] ntfy polling failed', { status: upstreamResponse.status });
      return NextResponse.json({ error: 'Push polling failed' }, { status: 502 });
    }

    const body = await upstreamResponse.text();
    const safeBody = body.includes(ntfyToken)
      ? body.split(ntfyToken).join('[redacted]')
      : body;

    return new NextResponse(safeBody, {
      status: 200,
      headers: {
        'Content-Type': upstreamResponse.headers.get('content-type') || 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    logger.error('[mobile ntfy] poll failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Push polling failed' }, { status: 500 });
  }
}
