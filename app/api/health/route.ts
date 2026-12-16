import { NextRequest, NextResponse } from 'next/server';
import { getHealthStatus, checkAlerts, type HealthStatus } from '@/lib/health';
import { getSession } from '@/lib/session';

// Ensure long-running background tasks (like auto-sort) are started in Node runtime.
// Health endpoint is regularly polled by Docker/K8s/systemd, so this is a reliable bootstrap.
import { startAutoSortDaemon } from '@/lib/auto-sort-daemon';

/**
 * Report service readiness, and detailed telemetry only to signed-in callers.
 *
 * Args:
 *   request: Health probe request; `mail`, `detailed` and `alerts` query flags
 *     refine the output for authenticated callers.
 *
 * Returns:
 *   Minimal `{ status, timestamp }` for anonymous probes, or the requested
 *   detail and alerts for an authenticated session.
 */
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const includeMailProvider = searchParams.get('mail') !== 'false';
  const requestedAlerts = searchParams.get('alerts') === 'true';
  const requestedDetailed = searchParams.get('detailed') === 'true';

  let authorized = false;
  try {
    authorized = Boolean(await getSession(request));
  } catch {
    authorized = false;
  }

  const includeAlerts = authorized && requestedAlerts;
  const detailed = authorized && requestedDetailed;

  try {
    // Fire-and-forget, but only after the handler is invoked (prevents starting daemon at build time).
    startAutoSortDaemon().catch((e) => {
      console.error('[health] Failed to start auto-sort daemon:', e);
    });

    const health = await getHealthStatus(includeMailProvider || includeAlerts);
    const alerts = includeAlerts ? await checkAlerts(health) : undefined;

    const response: HealthStatus & { alerts?: string[] } = { ...health };
    if (alerts) {
      response.alerts = alerts;
    }

    const statusCode = health.status === 'healthy' ? 200 : health.status === 'degraded' ? 200 : 503;

    if (!authorized) {
      return NextResponse.json(
        {
          status: health.status,
          timestamp: health.timestamp,
        },
        { status: statusCode }
      );
    }

    if (!detailed) {
      return NextResponse.json(
        {
          status: health.status,
          timestamp: health.timestamp,
          checks: health.checks,
          ...(alerts ? { alerts } : {}),
        },
        { status: statusCode }
      );
    }

    return NextResponse.json(response, { status: statusCode });
  } catch (error) {
    return NextResponse.json(
      {
        status: 'unhealthy',
        timestamp: new Date().toISOString(),
        ...(authorized
          ? { error: error instanceof Error ? error.message : 'Unknown error' }
          : {}),
      },
      { status: 503 }
    );
  }
}
