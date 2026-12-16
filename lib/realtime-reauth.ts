/**
 * Sends the browser to sign in only after the unusable session is gone.
 *
 * The SSE reauthorization event can arrive while the session cookie is still
 * present. Navigating to the login page with that cookie makes middleware bounce
 * the user straight back to mail, so the request to `/api/auth/me` runs first:
 * on a rejected grant it drops the session and answers 401, and only that answer
 * makes the login page reachable.
 */

type ReauthorizationRedirectOptions = {
  /** Request implementation, replaceable by tests. */
  fetchImpl?: typeof fetch;
  /** Navigation implementation, replaceable by tests. */
  assign?: (url: string) => void;
};

/**
 * Clears a dead session and redirects the browser to the login page.
 *
 * Args:
 *   locale: Current locale used to build the login URL.
 *   options: Request and navigation overrides for tests.
 */
export async function redirectToLoginAfterReauthorization(
  locale: string,
  options: ReauthorizationRedirectOptions = {}
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const assign = options.assign ?? ((url: string) => window.location.assign(url));

  let response: Response;
  try {
    response = await fetchImpl('/api/auth/me', { cache: 'no-store' });
  } catch {
    return;
  }

  if (response.status !== 401) {
    return;
  }

  assign(`/${locale}/login?redirect=${encodeURIComponent(`/${locale}/mail`)}`);
}
