import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-capabilities';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import { readBodyWithLimit } from '@/lib/request-body';
import {
  MAX_SIEVE_REQUEST_BYTES,
  MAX_SIEVE_SCRIPT_CHARS,
} from '@/lib/mail-request-limits';

const schema = z.object({
  content: z.string().min(1).max(MAX_SIEVE_SCRIPT_CHARS),
});

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const clientIp = getClientIp(request);
    const rateLimit = checkRateLimit(`${session.accountId}:${clientIp}`, 'api', request, clientIp);
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many requests', resetAt: rateLimit.resetAt },
        { status: 429 }
      );
    }

    const rawBody = await readBodyWithLimit(request, MAX_SIEVE_REQUEST_BYTES);
    if (rawBody === null) {
      return NextResponse.json({ error: 'Sieve script is too large' }, { status: 413 });
    }
    const body = JSON.parse(rawBody);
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

    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid request', details: error.issues }, { status: 400 });
    }
    console.error('[sieve/validate] Error:', error);
    return NextResponse.json({ error: 'Validation failed' }, { status: 500 });
  }
}
