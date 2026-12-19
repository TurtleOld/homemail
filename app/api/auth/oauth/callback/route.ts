import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveOAuthDiscoveryUrls } from '@/lib/oauth-discovery';
import { discoverOAuthEndpoints } from '@/lib/oauth-discovery-candidates';
import { fetchOAuthEndpoint } from '@/lib/oauth-http';
import { consumeOAuthState, isStateRecentlyConsumed } from '@/lib/oauth-state-store';
import { OAuthTokenStore, withAccountTokenLock } from '@/lib/oauth-token-store';
import { clearRefreshFailureCache } from '@/lib/oauth-jmap-client';
import { resumeAutoSortAccount } from '@/lib/auto-sort-pause';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';
import { resolveActualAccountId } from '@/lib/jmap-account-id';
import { createSession, getSession } from '@/lib/session';
import { getAccountSettings } from '@/lib/settings-store';
import { logger } from '@/lib/logger';
import { SecurityLogger } from '@/lib/security-logger';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import { buildPublicUrl } from '@/lib/public-url';
import { isSafeRedirectPath } from '@/lib/safe-redirect';
import { STALWART_OAUTH_SCOPES } from '@/lib/oauth-pkce';
import {
  clearOAuthStateCookie,
  getOAuthStateCookie,
  isOAuthStateCookieMatch,
} from '@/lib/oauth-state-cookie';

/**
 * Read the user's preferred locale from their saved settings.
 * Falls back to 'ru' (defaultLocale) if settings don't exist yet.
 *
 * Settings are read through the store that owns them, so this route cannot
 * disagree with it about where the file lives.
 */
async function getUserLocale(accountId: string): Promise<string> {
  try {
    const settings = await getAccountSettings(accountId);
    const language = settings.locale?.language;
    if (language === 'ru' || language === 'en') {
      return language;
    }
  } catch {
    // Settings file doesn't exist yet for new users
  }
  return 'ru';
}

const callbackSchema = z.object({
  code: z.string().min(1),
  state: z.string().min(1),
  error: z.string().nullish(),
});

// RFC 6749 §4.1.2.1 and §5.2 error codes. Anything else is provider noise that
// must not reach the logs verbatim.
const KNOWN_OAUTH_ERRORS = new Set([
  'invalid_request',
  'unauthorized_client',
  'access_denied',
  'unsupported_response_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'invalid_grant',
  'invalid_client',
]);

const UNKNOWN_OAUTH_ERROR = 'unknown_oauth_error';

const OAUTH_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Map a provider-supplied error code onto the fixed allowlist.
 *
 * Args:
 *   value: Error code from the query string or the token response body.
 *
 * Returns:
 *   The code itself when it is a standard one, `unknown_oauth_error` otherwise.
 */
function normalizeOAuthErrorCode(value: unknown): string {
  return typeof value === 'string' && KNOWN_OAUTH_ERRORS.has(value)
    ? value
    : UNKNOWN_OAUTH_ERROR;
}

/**
 * Read the error code from a failed token response.
 *
 * Only the allowlisted code is kept: the rest of the body can echo the request
 * back with the code and the PKCE verifier in it.
 *
 * Args:
 *   response: Failed response from the token endpoint.
 *
 * Returns:
 *   A standard OAuth error code, or `unknown_oauth_error`.
 */
async function readTokenErrorCode(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  return normalizeOAuthErrorCode(body?.error);
}

/**
 * GET /api/auth/oauth/callback
 * 
 * Handles OAuth callback from Stalwart: validates state, exchanges code for token
 * This is a server-side BFF endpoint - tokens never reach the frontend
 * 
 * Standard OAuth2 flow:
 * 1. User authorizes at Stalwart
 * 2. Stalwart redirects browser: GET /api/auth/oauth/callback?code=...&state=...
 * 3. Backend validates state, exchanges code for tokens (with PKCE)
 * 4. Backend stores tokens in server-side storage
 * 5. Backend creates httpOnly session cookie
 * 6. Backend responds with 302 redirect to /mail
 */
export async function GET(request: NextRequest) {
  const ip = getClientIp(request);
  const rateLimit = checkRateLimit(ip, 'oauth_callback', request);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests', resetAt: rateLimit.resetAt },
      { status: 429 }
    );
  }

  const searchParams = request.nextUrl.searchParams;

  try {
    // 1. Log the request for debugging without the query string: it carries the
    // authorization code and the state, which must never reach the logs.
    logger.info('[OAuth Callback] Received callback request', {
      pathname: request.nextUrl.pathname,
    });

    // 2. Parse and validate query parameters
    const rawParams = {
      code: searchParams.get('code'),
      state: searchParams.get('state'),
      error: searchParams.get('error'),
    };

    logger.info('[OAuth Callback] Parsed parameters', {
      hasCode: !!rawParams.code,
      hasState: !!rawParams.state,
      hasError: !!rawParams.error,
      codeLength: rawParams.code?.length || 0,
      stateLength: rawParams.state?.length || 0,
    });

    // The cookie proves this browser started the flow: a state that arrived
    // without it was produced for someone else. It is read, never consumed
    // here, so a foreign callback cannot cancel a flow running in another tab.
    const cookieState = await getOAuthStateCookie();
    const stateMatches = isOAuthStateCookieMatch(cookieState, rawParams.state ?? '');

    // Handle OAuth errors from Stalwart
    if (rawParams.error) {
      const providerError = normalizeOAuthErrorCode(rawParams.error);
      logger.error('[OAuth Callback] Authorization error from provider', {
        pathname: request.nextUrl.pathname,
        error: providerError,
      });
      SecurityLogger.logLoginFailed(request, 'unknown', `OAuth provider error: ${providerError}`);

      // The flow is over for this browser: nothing else can consume the state.
      if (stateMatches) {
        await clearOAuthStateCookie();
      }

      // Only expose a fixed, safe error code in the URL — never provider details.
      const loginUrl = buildPublicUrl('/login', request);
      loginUrl.searchParams.set('error_code', 'oauth_provider_error');
      return NextResponse.redirect(loginUrl);
    }

    // Validate required parameters (BEFORE zod parsing to provide better error messages)
    if (!rawParams.code || !rawParams.state) {
      const missingParams = [];
      if (!rawParams.code) missingParams.push('code');
      if (!rawParams.state) missingParams.push('state');

      logger.error('[OAuth Callback] Missing required parameters', {
        missing: missingParams,
      });
      SecurityLogger.logLoginFailed(request, 'unknown', `Missing OAuth callback parameters: ${missingParams.join(', ')}`);

      const loginUrl = buildPublicUrl('/login', request);
      loginUrl.searchParams.set('error_code', 'oauth_invalid_request');
      return NextResponse.redirect(loginUrl);
    }

    const { code, state } = callbackSchema.parse(rawParams);

    logger.info('[OAuth Callback] Processing callback', {
      codeLength: code.length,
    });

    // 2. Validate and consume state (one-time use, CSRF protection)
    if (!stateMatches) {
      logger.error('[OAuth Callback] State cookie missing or mismatched');
      SecurityLogger.logLoginFailed(request, 'unknown', 'OAuth state cookie mismatch (CSRF)');

      const loginUrl = buildPublicUrl('/login', request);
      loginUrl.searchParams.set('error_code', 'oauth_state_invalid');
      return NextResponse.redirect(loginUrl);
    }

    // This browser owned the flow, so the state is spent here.
    await clearOAuthStateCookie();

    const consumedState = await consumeOAuthState(state);

    if (!consumedState) {
      // Check if state was recently consumed by another worker process (duplicate request scenario).
      // Next.js production runs multiple workers, each with separate memory - the in-memory Set
      // guard doesn't work across workers, so we use the file-based consumedAt marker instead.
      const recentlyConsumed = await isStateRecentlyConsumed(state);
      if (recentlyConsumed) {
        // Another worker already processed this callback successfully.
        // Wait briefly for the session to be written, then redirect to mail.
        logger.info('[OAuth Callback] State consumed by another worker (duplicate request), waiting for session');
        await new Promise((resolve) => setTimeout(resolve, 500));
        const existingSession = await getSession(request);
        if (existingSession) {
          const dupLocale = await getUserLocale(existingSession.accountId);
          const mailUrl = buildPublicUrl(`/${dupLocale}/mail`, request);
          logger.info('[OAuth Callback] Duplicate request resolved via session, redirecting to mail');
          return NextResponse.redirect(mailUrl);
        }
        // Session cookie not readable in this response (set by the other parallel request).
        // Redirect to mail anyway — by the time the browser follows this redirect,
        // the session cookie from the first successful response will be available.
        logger.info('[OAuth Callback] Duplicate request - redirecting to mail (session cookie will be set by first response)');
        const defaultLocale = 'ru';
        const mailUrl = buildPublicUrl(`/${defaultLocale}/mail`, request);
        return NextResponse.redirect(mailUrl);
      }

      logger.error('[OAuth Callback] Invalid or expired state');
      SecurityLogger.logLoginFailed(request, 'unknown', 'Invalid OAuth state (CSRF or expired)');

      const loginUrl = buildPublicUrl('/login', request);
      loginUrl.searchParams.set('error_code', 'oauth_state_invalid');
      return NextResponse.redirect(loginUrl);
    }

    const { codeVerifier } = consumedState;

    logger.info('[OAuth Callback] State validated successfully');

    // 3. Get configuration from environment
    const baseUrl = process.env.STALWART_BASE_URL || 'http://stalwart:8080';
    const publicUrl = process.env.STALWART_PUBLIC_URL;
    const clientId = process.env.OAUTH_CLIENT_ID;
    const redirectUri = process.env.OAUTH_REDIRECT_URI;

    if (!publicUrl || !clientId || !redirectUri) {
      logger.error('[OAuth Callback] Missing configuration — check env vars STALWART_PUBLIC_URL, OAUTH_CLIENT_ID, OAUTH_REDIRECT_URI');
      const loginUrl = buildPublicUrl('/login', request);
      loginUrl.searchParams.set('error_code', 'oauth_configuration_error');
      return NextResponse.redirect(loginUrl);
    }

    // 4. Discover token endpoint. The candidates come from the shared resolver
    // so this route fetches the same document the authorize route used to
    // register the code.
    const discoveryUrls = resolveOAuthDiscoveryUrls();
    if (discoveryUrls.length === 0) {
      throw new Error('No OAuth discovery URL configured — check OAUTH_DISCOVERY_URL, STALWART_BASE_URL, STALWART_PUBLIC_URL');
    }

    const { endpoints } = await discoverOAuthEndpoints(discoveryUrls, {
      timeoutMs: OAUTH_REQUEST_TIMEOUT_MS,
      onCandidateError: (candidate, error) => {
        logger.warn('[OAuth Callback] Discovery candidate failed', {
          discoveryUrl: candidate,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    });

    if (!endpoints.token_endpoint) {
      throw new Error('token_endpoint not found in discovery response');
    }

    logger.info('[OAuth Callback] Exchanging code for token', {
      tokenEndpoint: endpoints.token_endpoint,
    });

    // 5. Exchange authorization code for tokens (with PKCE verifier)
    const tokenBody = new URLSearchParams();
    tokenBody.append('grant_type', 'authorization_code');
    tokenBody.append('code', code);
    tokenBody.append('redirect_uri', redirectUri);
    tokenBody.append('client_id', clientId);
    tokenBody.append('code_verifier', codeVerifier); // PKCE proof

    const tokenResponse = await fetchOAuthEndpoint(endpoints.token_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
      },
      body: tokenBody.toString(),
      signal: AbortSignal.timeout(OAUTH_REQUEST_TIMEOUT_MS),
    });

    if (!tokenResponse.ok) {
      logger.error('[OAuth Callback] Token exchange failed', {
        pathname: request.nextUrl.pathname,
        status: tokenResponse.status,
        error: await readTokenErrorCode(tokenResponse),
      });

      SecurityLogger.logLoginFailed(request, 'unknown', `Token exchange failed: ${tokenResponse.status}`);

      const loginUrl = buildPublicUrl('/login', request);
      loginUrl.searchParams.set('error_code', 'oauth_token_exchange_failed');
      return NextResponse.redirect(loginUrl);
    }

    const tokenData = await tokenResponse.json();

    if (!tokenData.access_token) {
      logger.error('[OAuth Callback] No access_token in response');
      const loginUrl = buildPublicUrl('/login', request);
      loginUrl.searchParams.set('error_code', 'oauth_token_exchange_failed');
      return NextResponse.redirect(loginUrl);
    }

    logger.info('[OAuth Callback] Tokens received successfully');

    // 6. Get user info from JMAP session
    // Create JMAP client directly with access token (no need for OAuthJMAPClient yet)
    const jmapClient = new JMAPClient(
      baseUrl,
      tokenData.access_token,
      '' // accountId will be determined from session
    );

    const jmapSession = await jmapClient.getSession();

    const accountId = resolveActualAccountId(jmapSession, '');
    const account = jmapSession.accounts[accountId];

    if (!account) {
      throw new Error('No accounts found in JMAP session');
    }

    const email = account.name || accountId;

    logger.info('[OAuth Callback] User account determined', { accountId, email });

    // 7. Store tokens with account ID
    const tokenStore = new OAuthTokenStore();
    const expiresAt = tokenData.expires_in ? Date.now() + (tokenData.expires_in * 1000) : undefined;

    logger.info('[OAuth Callback] Storing token', {
      accountId,
      email,
      hasRefreshToken: !!tokenData.refresh_token,
      expiresIn: tokenData.expires_in,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : 'never',
      scopes: tokenData.scope || 'default',
    });

    // Sign-in is serialized with refresh and logout for the account: a logout
    // that runs while the token is being stored must not delete it afterwards,
    // and vice versa.
    const sessionId = await withAccountTokenLock(accountId, async (lease) => {
      await lease?.assertHeld();
      await tokenStore.saveToken(accountId, {
        accessToken: tokenData.access_token,
        tokenType: tokenData.token_type || 'Bearer',
        expiresAt,
        refreshToken: tokenData.refresh_token,
        scopes: tokenData.scope?.split(' ') ?? [...STALWART_OAUTH_SCOPES],
      });

      await lease?.assertHeld();
      // The grant the previous token belonged to is gone; a failure recorded
      // against it would keep refusing this new token for the rest of its
      // cooldown.
      clearRefreshFailureCache(accountId);
      resumeAutoSortAccount(accountId);

      // Verify token was saved correctly
      const savedToken = await tokenStore.getToken(accountId);
      if (savedToken) {
        logger.info('[OAuth Callback] Token saved and verified successfully', {
          accountId,
          hasAccessToken: !!savedToken.accessToken,
          hasRefreshToken: !!savedToken.refreshToken,
        });
      } else {
        logger.error('[OAuth Callback] Token verification failed - token not found after save', { accountId });
      }

      // 8. Create app session (httpOnly cookie)
      await lease?.assertHeld();
      return createSession(accountId, email, request);
    });

    logger.info('[OAuth Callback] Session created', { sessionId, accountId, email });

    SecurityLogger.logLoginSuccess(request, email, accountId);

    // 9. Return the user to the page that sent them to sign-in, if the flow
    // recorded one: without it, an expired session on /settings would drop
    // them in the inbox. The path was validated before it was stored, and is
    // re-checked here because it is replayed as a redirect.
    const { redirectTo } = consumedState;
    if (redirectTo && isSafeRedirectPath(redirectTo)) {
      logger.info('[OAuth Callback] Redirecting to the requested page');
      return NextResponse.redirect(buildPublicUrl(redirectTo, request));
    }

    const userLocale = await getUserLocale(accountId);
    const mailUrl = buildPublicUrl(`/${userLocale}/mail`, request);
    logger.info('[OAuth Callback] Redirecting to mail inbox', { locale: userLocale });
    return NextResponse.redirect(mailUrl);

  } catch (error) {
    if (error instanceof z.ZodError) {
      logger.error('[OAuth Callback] Validation error', { errors: error.issues });
      const loginUrl = buildPublicUrl('/login', request);
      loginUrl.searchParams.set('error_code', 'oauth_invalid_request');
      return NextResponse.redirect(loginUrl);
    }

    // Log full detail server-side; expose only a stable code to the client.
    logger.error('[OAuth Callback] Unhandled error', {
      message: error instanceof Error ? error.message : String(error),
    });
    SecurityLogger.logLoginFailed(request, 'unknown', `OAuth callback error: ${error instanceof Error ? error.message : String(error)}`);

    const loginUrl = buildPublicUrl('/login', request);
    loginUrl.searchParams.set('error_code', 'oauth_failed');
    return NextResponse.redirect(loginUrl);
  }
}
