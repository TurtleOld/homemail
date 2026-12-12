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
 * Tell whether a JMAP or token-endpoint failure means the credential is dead.
 *
 * Args:
 *   error: Failure raised while talking to the provider.
 *
 * Returns:
 *   True when the server definitively rejected the credential.
 */
export function isCredentialRejection(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  if (/\b401\b|\b403\b|Unauthorized|invalid_grant|invalid_token|invalid_client|unauthorized_client/i.test(error.message)) {
    return true;
  }

  return (error as { status?: number }).status === 401 || (error as { status?: number }).status === 403;
}
