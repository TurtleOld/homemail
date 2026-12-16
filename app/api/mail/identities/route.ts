import { NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

export async function GET() {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const provider = getMailProviderForAccount(session.accountId);
    const identities = await provider.getIdentities(session.accountId);

    return NextResponse.json(identities);
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    logger.error('[Identities] Error:', error);
    return NextResponse.json({ error: 'Failed to load sender identities' }, { status: 500 });
  }
}
