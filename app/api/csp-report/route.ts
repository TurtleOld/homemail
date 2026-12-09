import { NextRequest, NextResponse } from 'next/server';
import { SecurityLogger } from '@/lib/security-logger';
import { getClientIp } from '@/lib/client-ip';
import { checkRateLimit } from '@/lib/rate-limit';
import { readBodyWithLimit } from '@/lib/request-body';

const MAX_BODY_BYTES = 8 * 1024;

// Receives Content-Security-Policy violation reports (report-uri directive).
// Browsers POST application/csp-report or application/reports+json payloads.
export async function POST(request: NextRequest) {
  // Any page can make a browser emit these, so a flood is cheap to trigger:
  // drop it silently instead of writing one log line per report.
  if (!checkRateLimit(getClientIp(request), 'csp_report').allowed) {
    return new NextResponse(null, { status: 204 });
  }

  try {
    const raw = await readBodyWithLimit(request, MAX_BODY_BYTES);
    if (raw === null) {
      return new NextResponse(null, { status: 204 });
    }

    let report: Record<string, unknown> = {};
    const body: unknown = raw ? JSON.parse(raw) : null;
    if (body != null) {
      if (Array.isArray(body)) {
        // application/reports+json (Reporting API v1) — array of report objects
        report = body[0]?.body ?? body[0] ?? {};
      } else if (typeof body === 'object') {
        // application/csp-report — wraps payload in { "csp-report": { ... } }
        // application/json — flat object
        report = (body as any)['csp-report'] ?? body;
      }
    }

    SecurityLogger.logCspViolation(request, {
      blockedUri: report['blocked-uri'] ?? report.blockedURL,
      violatedDirective: report['violated-directive'] ?? report.effectiveDirective,
      documentUri: report['document-uri'] ?? report.documentURL,
      sourceFile: report['source-file'],
      lineNumber: report['line-number'],
      columnNumber: report['column-number'],
    });
  } catch {
    // Never let CSP report endpoint error — just swallow
  }

  return new NextResponse(null, { status: 204 });
}
