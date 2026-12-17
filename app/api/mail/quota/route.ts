import { NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

export async function GET() {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const provider = getMailProviderForAccount(session.accountId);
    const quota =
      typeof provider.getMailboxQuota === 'function'
        ? await provider.getMailboxQuota(session.accountId)
        : null;

    return NextResponse.json(quota);
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    console.error('[quota] Error fetching mailbox quota:', error);
    return NextResponse.json({ error: 'Failed to fetch mailbox quota' }, { status: 500 });
  }
}
