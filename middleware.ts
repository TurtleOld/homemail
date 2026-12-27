import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { buildContentSecurityPolicy } from '@/lib/csp-policy';
import { buildPublicUrl } from '@/lib/public-url';
import { firstHeaderValue, isTrustProxyEnabled } from '@/lib/proxy-headers';
import { isSafeRedirectPath } from '@/lib/safe-redirect';
import { validateCsrf } from '@/lib/csrf';
import createMiddleware from 'next-intl/middleware';
import { routing } from '@/i18n/routing';

const intlMiddleware = createMiddleware(routing);

function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function ensureCsrfCookie(request: NextRequest, response: NextResponse): NextResponse {
  if (request.cookies.get('csrf_token')) {
    return response;
  }
  const token = generateToken();
  const forwardedProto = isTrustProxyEnabled()
    ? firstHeaderValue(request.headers.get('x-forwarded-proto'))
    : undefined;
  const secureCookie =
    process.env.NODE_ENV === 'production' ||
    process.env.USE_HTTPS === 'true' ||
    forwardedProto === 'https';
  response.cookies.set('csrf_token', token, {
    httpOnly: false,
    secure: secureCookie,
    sameSite: 'lax',
    path: '/',
    ...(process.env.CSRF_COOKIE_DOMAIN ? { domain: process.env.CSRF_COOKIE_DOMAIN } : {}),
    maxAge: 24 * 60 * 60,
  });
  return response;
}

// Extract locale prefix from pathname (/ru, /en)
function getLocaleFromPath(pathname: string): string {
  const locales = routing.locales as readonly string[];
  const segment = pathname.split('/')[1];
  return locales.includes(segment) ? segment : routing.defaultLocale;
}

/**
 * Build the sign-in URL for a protected page.
 *
 * Args:
 *   request: Incoming request, used for the public origin.
 *   pathname: Path the browser asked for.
 *   locale: Locale prefix of that path.
 *
 * Returns:
 *   The login URL, carrying the full path and query when it is a safe relative
 *   target, so the user returns to the folder and search they came from.
 */
function loginUrlFor(request: NextRequest, pathname: string, locale: string): URL {
  const loginUrl = buildPublicUrl(`/${locale}/login`, request);
  const target = `${pathname}${request.nextUrl.search}`;
  if (isSafeRedirectPath(target)) {
    loginUrl.searchParams.set('redirect', target);
  }
  return loginUrl;
}

async function handleRequest(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // API routes: auth is handled separately (no locale prefix)
  if (pathname.startsWith('/api/auth/')) {
    return NextResponse.next();
  }

  // Mobile API routes authenticate with OAuth bearer tokens, not the session cookie
  if (pathname.startsWith('/api/mobile/')) {
    return NextResponse.next();
  }

  // FCM push relay authenticates registration with OAuth bearer tokens and
  // hooks are invoked directly by Stalwart PushSubscription.
  if (pathname.startsWith('/api/push/fcm/')) {
    return NextResponse.next();
  }

  // Browsers post CSP reports on their own, without cookies or custom headers.
  if (pathname === '/api/csp-report') {
    return NextResponse.next();
  }

  if (pathname.startsWith('/api/')) {
    // Checked before the session gate so unauthenticated mutating requests are
    // rejected as CSRF failures and never reach a route handler.
    if (!(await validateCsrf(request))) {
      return NextResponse.json({ error: 'CSRF validation failed' }, { status: 403 });
    }

    if (pathname === '/api/health') {
      return NextResponse.next();
    }

    const sessionCookie = request.cookies.get('mail_session');
    if (!sessionCookie) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return NextResponse.next();
  }

  // Determine locale for page routes
  const locale = getLocaleFromPath(pathname);

  // Visual-regression fixtures are development-only helpers.
  if (
    process.env.NODE_ENV === 'production' &&
    pathname.match(/^\/(ru|en)\/visual-regression(\/|$)/)
  ) {
    return new NextResponse('Not Found', { status: 404 });
  }

  // Routes under /[locale]/(mail|settings|contacts) require auth
  if (pathname.match(/^\/(ru|en)\/(mail|settings|contacts)(\/|$)/)) {
    const sessionCookie = request.cookies.get('mail_session');
    if (!sessionCookie) {
      return NextResponse.redirect(loginUrlFor(request, pathname, locale));
    }
    // Apply next-intl middleware then add CSRF cookie
    const intlResponse = intlMiddleware(request);
    return ensureCsrfCookie(request, intlResponse ?? NextResponse.next());
  }

  // Login page: redirect to mail if already authenticated
  if (pathname.match(/^\/(ru|en)\/login$/)) {
    const sessionCookie = request.cookies.get('mail_session');
    if (sessionCookie) {
      return NextResponse.redirect(buildPublicUrl(`/${locale}/mail`, request));
    }
  }

  // For all other page routes, run next-intl middleware (locale detection & routing)
  return intlMiddleware(request);
}

export async function middleware(request: NextRequest) {
  const response = await handleRequest(request);
  if (!response || process.env.NODE_ENV !== 'production') {
    return response;
  }

  // next.config.js headers are fixed at build time, so USE_HTTPS from the
  // runtime environment has to be applied per request here.
  const useHttps = process.env.USE_HTTPS === 'true';
  response.headers.set('Content-Security-Policy', buildContentSecurityPolicy({ useHttps }));
  if (useHttps) {
    response.headers.set(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains; preload'
    );
  }
  return response;
}

export const config = {
  matcher: [
    // API routes
    '/api/:path*',
    // Locale-prefixed page routes (exclude static files and _next)
    '/(ru|en)/:path*',
    // Root path for locale redirect
    '/',
  ],
};
