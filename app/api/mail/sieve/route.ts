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

function unsupportedSieveResponse(error: unknown): NextResponse | null {
  if (!(error instanceof UnsupportedCapabilityError)) return null;
  return NextResponse.json({ error: 'Sieve is not supported by this server' }, { status: 501 });
}

export async function GET(request: NextRequest) {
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

    const provider = getMailProviderForAccount(session.accountId);
    if (typeof provider.getSieveScripts !== 'function') {
      return NextResponse.json({ error: 'Sieve is not supported by provider' }, { status: 501 });
    }
    const scripts = await provider.getSieveScripts(session.accountId);
    return NextResponse.json(scripts);
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    const unsupported = unsupportedSieveResponse(error);
    if (unsupported) {
      return unsupported;
    }

    console.error('[sieve] Error fetching scripts:', error);
    return NextResponse.json({ error: 'Failed to fetch Sieve scripts' }, { status: 500 });
  }
}

const postSchema = z.object({
  id: z.string().max(256).optional(),
  name: z.string().max(255).nullable().default(null),
  content: z.string().min(1).max(MAX_SIEVE_SCRIPT_CHARS),
  activate: z.boolean().optional().default(false),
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
    const data = postSchema.parse(body);

    const provider = getMailProviderForAccount(session.accountId);
    if (typeof provider.createOrUpdateSieveScript !== 'function') {
      return NextResponse.json({ error: 'Sieve is not supported by provider' }, { status: 501 });
    }
    const result = await provider.createOrUpdateSieveScript({
      accountId: session.accountId,
      existingId: data.id,
      name: data.name,
      content: data.content,
      activate: data.activate,
    });

    return NextResponse.json(result);
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    const unsupported = unsupportedSieveResponse(error);
    if (unsupported) {
      return unsupported;
    }

    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid request', details: error.issues }, { status: 400 });
    }
    console.error('[sieve] Error saving script:', error);
    return NextResponse.json({ error: 'Failed to save Sieve script' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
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

    const id = request.nextUrl.searchParams.get('id');
    if (!id) {
      return NextResponse.json({ error: 'Script ID required' }, { status: 400 });
    }
    if (id.length > 256) {
      return NextResponse.json({ error: 'Invalid script ID' }, { status: 400 });
    }

    const provider = getMailProviderForAccount(session.accountId);
    if (typeof provider.deleteSieveScript !== 'function') {
      return NextResponse.json({ error: 'Sieve is not supported by provider' }, { status: 501 });
    }
    await provider.deleteSieveScript(id, session.accountId);
    return NextResponse.json({ success: true });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    const unsupported = unsupportedSieveResponse(error);
    if (unsupported) {
      return unsupported;
    }

    console.error('[sieve] Error deleting script:', error);
    return NextResponse.json({ error: 'Failed to delete Sieve script' }, { status: 500 });
  }
}
