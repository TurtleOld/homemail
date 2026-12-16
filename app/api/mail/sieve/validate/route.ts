import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-capabilities';

const schema = z.object({
  content: z.string().min(1),
});

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { content } = schema.parse(body);

    const provider = getMailProviderForAccount(session.accountId);
    if (typeof provider.validateSieveScript !== 'function') {
      return NextResponse.json({ error: 'Sieve is not supported by provider' }, { status: 501 });
    }
    const result = await provider.validateSieveScript(content, session.accountId);
    return NextResponse.json(result);
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    if (error instanceof UnsupportedCapabilityError) {
      return NextResponse.json({ error: 'Sieve is not supported by this server' }, { status: 501 });
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid request', details: error.issues }, { status: 400 });
    }
    console.error('[sieve/validate] Error:', error);
    return NextResponse.json({ error: 'Validation failed' }, { status: 500 });
  }
}
