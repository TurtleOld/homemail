/**
 * Build the production Content-Security-Policy header value.
 *
 * Shared between next.config.js and middleware: route headers are baked at
 * build time, while USE_HTTPS is read from the runtime environment.
 *
 * @param {{ useHttps?: boolean, reportOnly?: boolean }} [options]
 * @returns {string} Serialized CSP policy.
 */
function buildContentSecurityPolicy({ useHttps = false, reportOnly = false } = {}) {
  const directives = [
    "default-src 'self'",
    reportOnly
      ? "script-src 'self' 'unsafe-inline'"
      : "script-src 'self' 'unsafe-eval' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];

  if (useHttps && !reportOnly) {
    directives.push('upgrade-insecure-requests');
  }
  if (reportOnly) {
    directives.push('report-uri /api/csp-report');
  }

  return directives.join('; ');
}

module.exports = { buildContentSecurityPolicy };
