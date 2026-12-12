import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { logger } from '@/lib/logger';
import { getPublicStalwartManagementUrl } from '@/lib/stalwart-management-url';

/**
 * Tell the settings page where the Stalwart admin panel lives.
 *
 * The panel is not proxied: it authenticates with the administrator's own
 * credentials, which HomeMail does not hold for any account, so the operator
 * signs in to Stalwart directly and the response only carries the address.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    return NextResponse.json(
      {
        available: false,
        error: 'The Stalwart admin panel is served by Stalwart itself',
        code: 'STALWART_ADMIN_REQUIRES_DIRECT_LOGIN',
        message:
          'Open the Stalwart management interface and sign in with administrator credentials',
        adminUrl: getPublicStalwartManagementUrl(),
      },
      { status: 200 }
    );
  } catch (error) {
    logger.error('Failed to resolve the Stalwart management URL:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
