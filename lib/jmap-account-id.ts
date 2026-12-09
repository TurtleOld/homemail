/**
 * Selection of the JMAP account that holds mail data.
 *
 * The app keys an account by its login address, while every JMAP call has to
 * address the mail data through the id the server reports. JMAP keys
 * `primaryAccounts` by capability (RFC 8620, section 2), and a server may list
 * a shared account before the primary one, so the first key of `accounts` is
 * only a last resort.
 */

/** Session fields needed to pick the mail account. */
export interface JmapAccountSession {
  primaryAccounts?: {
    mail?: string;
    'urn:ietf:params:jmap:mail'?: string;
  };
  accounts?: Record<string, unknown>;
}

/**
 * Picks the account id every JMAP call has to be made against.
 *
 * Args:
 *   session: Session reported by the server.
 *   accountId: Account id the app stores.
 *
 * Returns:
 *   The mail account id of the session, falling back to the first account and
 *   finally to the stored id.
 */
export function resolveActualAccountId(session: JmapAccountSession, accountId: string): string {
  const primaryAccounts = session.primaryAccounts;
  return (
    primaryAccounts?.['urn:ietf:params:jmap:mail'] ||
    primaryAccounts?.mail ||
    Object.keys(session.accounts ?? {})[0] ||
    accountId
  );
}
