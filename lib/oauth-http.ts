/**
 * HTTP helper for OAuth token and revocation endpoints.
 *
 * Token requests carry client secrets, refresh tokens and authorization codes,
 * so a redirect must never forward them to another origin. Manual redirect
 * handling follows only same-origin hops.
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * Cancels a response body that will not be read.
 *
 * Args:
 *   response: Response whose body is no longer needed.
 */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A mock or already consumed body has nothing left to cancel.
  }
}

/**
 * Sends a request to an OAuth endpoint without following cross-origin redirects.
 *
 * Args:
 *   input: Absolute endpoint URL from discovery.
 *   init: Request options such as method, headers, body and signal.
 *
 * Returns:
 *   The final response, after following at most a few same-origin redirects.
 *
 * Raises:
 *   Error: A redirect points to another origin, has an invalid location, or
 *     exceeds the redirect limit.
 */
export async function fetchOAuthEndpoint(
  input: string | URL,
  init: RequestInit = {}
): Promise<Response> {
  const initialUrl = new URL(input);
  const trustedOrigin = initialUrl.origin;
  let currentUrl = initialUrl;
  let currentInit: RequestInit = { ...init, redirect: 'manual' };
  let response = await fetch(currentUrl.toString(), currentInit);

  for (let redirects = 0; REDIRECT_STATUSES.has(response.status); ) {
    const location = response.headers?.get?.('location');
    if (!location) {
      return response;
    }
    await discardBody(response);
    if (redirects >= MAX_REDIRECTS) {
      throw new Error('OAuth endpoint redirected too many times');
    }
    redirects += 1;

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new Error(`OAuth endpoint returned an invalid redirect location: ${location}`);
    }
    if (nextUrl.origin !== trustedOrigin) {
      throw new Error(`OAuth endpoint redirect to untrusted origin: ${nextUrl.origin}`);
    }

    const method = (currentInit.method ?? 'GET').toUpperCase();
    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) && method === 'POST')
    ) {
      const headers = new Headers(currentInit.headers);
      headers.delete('content-type');
      currentInit = { ...currentInit, method: 'GET', headers };
      delete currentInit.body;
    }

    currentUrl = nextUrl;
    response = await fetch(currentUrl.toString(), currentInit);
  }

  return response;
}
