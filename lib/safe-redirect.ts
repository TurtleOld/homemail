/**
 * Decide whether a value can be used as an in-app redirect target.
 *
 * Values come from query parameters and are handed to the router, which
 * resolves anything absolute — so the check has to reject every shape a URL
 * parser would send off-site.
 */

// Only the origin matters, so any valid base serves as the reference.
const REFERENCE_BASE = 'https://homemail.invalid';

/**
 * Tell whether a redirect target stays on this site.
 *
 * Args:
 *   value: Candidate target, usually a `redirect` query parameter.
 *
 * Returns:
 *   True for a relative path such as "/ru/mail", false otherwise.
 */
export function isSafeRedirectPath(value: string | null | undefined): boolean {
  if (!value) return false;
  // "//host" is protocol-relative and leaves the site; "/" alone is fine.
  if (!value.startsWith('/') || value.startsWith('//')) return false;
  // URL parsers strip tab/CR/LF before resolving, so "/\t/evil.test" would
  // become "//evil.test".
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  // Browsers treat "\" as "/" in http(s) URLs, so "/\host" drops the site too.
  if (value.includes('\\')) return false;
  // Final authority: after the parser's normalization the value must still
  // resolve inside the reference origin.
  try {
    return new URL(value, REFERENCE_BASE).origin === REFERENCE_BASE;
  } catch {
    return false;
  }
}
