/**
 * Raised when a stored grant cannot be used any more and only a new
 * authorization restores access.
 *
 * Covers a missing token, a token the server rejects and a refresh the
 * authorization server refuses with a terminal grant error. Transient failures
 * (network errors, 5xx, timeouts) are not reported this way: they leave the
 * session intact so a retry can succeed.
 */
export class OAuthReauthorizationRequiredError extends Error {
  constructor(message = 'OAuth authorization required') {
    super(message);
    this.name = 'OAuthReauthorizationRequiredError';
  }
}

/**
 * Tell whether an error carries a structured HTTP 401 or 403 status.
 *
 * Free-form messages can mention Unauthorized or 401 while parsing a broken
 * payload; only the status attached by the HTTP layer proves the credential
 * was rejected.
 *
 * Args:
 *   error: Failure raised while talking to the provider.
 *
 * Returns:
 *   True when the error carries HTTP status 401 or 403.
 */
export function isHttpCredentialRejection(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403;
}

/**
 * Tell whether a JMAP or token-endpoint failure means the credential is dead.
 *
 * Args:
 *   error: Failure raised while talking to the provider.
 *
 * Returns:
 *   True when the server definitively rejected the credential.
 */
export function isCredentialRejection(error: unknown): boolean {
  return isHttpCredentialRejection(error);
}
