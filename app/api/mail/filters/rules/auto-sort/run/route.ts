import { NextRequest, NextResponse } from 'next/server';
import { getClientIp } from '@/lib/client-ip';
import { checkRateLimit } from '@/lib/rate-limit';
import { getSession } from '@/lib/session';
import { processAutoSortRules } from '@/scripts/process-auto-sort-rules';

/**
 * Start auto-sort for the signed-in account in the background.
 *
 * Args:
 *   request: Authenticated request; its client address shares the rate-limit
 *     bucket with the session account.
 *
 * Returns:
 *   200 once processing is scheduled, 401 without a session, or 429 when the
 *   rate limit is exceeded.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const rateLimit = checkRateLimit(
      `${session.accountId}:${getClientIp(request)}`,
      'auto_sort_run',
      request
    );
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many requests', resetAt: rateLimit.resetAt },
        { status: 429 }
      );
    }

    void processAutoSortRules(session.accountId).catch((error) => {
      console.error('[auto-sort-run] Error processing auto-sort rules:', error);
    });

    return NextResponse.json({
      success: true,
      message: 'Auto-sort rules processing started',
    });
  } catch (error) {
    console.error('[auto-sort-run] Error scheduling auto-sort rules:', error);
    return NextResponse.json(
      {
        error: 'Failed to process auto-sort rules',
        message: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
