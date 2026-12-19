import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-capabilities';
import { SieveStateMismatchError, type MailProvider } from '@/providers/mail-provider';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import { readBodyWithLimit } from '@/lib/request-body';

const UNSUPPORTED_MESSAGE = 'Auto-reply is not supported by this server';
const MAX_VACATION_REQUEST_BYTES = 512 * 1024;
const MAX_VACATION_BODY_CHARS = 100_000;

function unsupportedVacationResponse(error: unknown): NextResponse | null {
  if (!(error instanceof UnsupportedCapabilityError)) return null;
  return NextResponse.json({ error: UNSUPPORTED_MESSAGE }, { status: 501 });
}

const vacationUpdateSchema = z.object({
  isEnabled: z.boolean().optional(),
  fromDate: z.string().datetime().nullable().optional(),
  toDate: z.string().datetime().nullable().optional(),
  subject: z.string().max(1000).nullable().optional(),
  textBody: z.string().max(MAX_VACATION_BODY_CHARS).nullable().optional(),
  htmlBody: z.string().max(MAX_VACATION_BODY_CHARS).nullable().optional(),
  confirmSwitchActiveScriptId: z.string().max(256).optional(),
});

type ActiveScriptRef = { id: string; name: string | null };

type SieveSnapshot = {
  activeScript: ActiveScriptRef | null;
  state?: string;
};

function isVacationOwnScript(script: { id: string; name: string | null }): boolean {
  return script.name === 'vacation' || script.id === 'vacation';
}

async function readSieveSnapshot(
  accountId: string,
  provider: MailProvider
): Promise<SieveSnapshot | null> {
  try {
    let scripts;
    let state: string | undefined;
    if (typeof provider.getSieveScriptsWithState === 'function') {
      const listed = await provider.getSieveScriptsWithState(accountId, {
        includeContent: false,
      });
      scripts = listed.scripts;
      state = listed.state;
    } else if (typeof provider.getSieveScripts === 'function') {
      scripts = await provider.getSieveScripts(accountId, { includeContent: false });
    } else {
      return null;
    }
    const active = scripts.find(
      (script) => script.isActive && !isVacationOwnScript(script)
    );
    return {
      activeScript: active ? { id: active.id, name: active.name ?? null } : null,
      state,
    };
  } catch (error) {
    if (error instanceof UnsupportedCapabilityError) {
      return null;
    }
    throw error;
  }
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
    if (typeof provider.getVacationResponse !== 'function') {
      return NextResponse.json({ error: UNSUPPORTED_MESSAGE }, { status: 501 });
    }
    const response = await provider.getVacationResponse(session.accountId);
    return NextResponse.json(response);
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    const unsupported = unsupportedVacationResponse(error);
    if (unsupported) {
      return unsupported;
    }

    console.error('[vacation] Error loading auto-reply state:', error);
    return NextResponse.json({ error: 'Failed to load auto-reply settings' }, { status: 500 });
  }
}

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

    const rawBody = await readBodyWithLimit(request, MAX_VACATION_REQUEST_BYTES);
    if (rawBody === null) {
      return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
    }
    const body = JSON.parse(rawBody);
    const data = vacationUpdateSchema.parse(body);

    const provider = getMailProviderForAccount(session.accountId);
    if (typeof provider.setVacationResponse !== 'function') {
      return NextResponse.json({ error: UNSUPPORTED_MESSAGE }, { status: 501 });
    }
    const sieveSnapshot = await readSieveSnapshot(session.accountId, provider);
    const activeScript = sieveSnapshot?.activeScript ?? null;
    if (
      data.isEnabled === true &&
      activeScript &&
      data.confirmSwitchActiveScriptId !== activeScript.id
    ) {
      return NextResponse.json(
        {
          error: 'Another Sieve script is active',
          code: 'active_script_conflict',
          activeScript,
        },
        { status: 409 }
      );
    }
    const { confirmSwitchActiveScriptId: _confirmSwitchActiveScriptId, ...updates } = data;
    const state = sieveSnapshot?.state;
    try {
      if (state !== undefined) {
        await provider.setVacationResponse(session.accountId, updates, {
          ifInState: state,
        });
      } else {
        await provider.setVacationResponse(session.accountId, updates);
      }
    } catch (error) {
      if (error instanceof SieveStateMismatchError) {
        const latest = await readSieveSnapshot(session.accountId, provider).catch(
          () => null
        );
        if (latest?.activeScript) {
          return NextResponse.json(
            {
              error: 'Another Sieve script is active',
              code: 'active_script_conflict',
              activeScript: latest.activeScript,
            },
            { status: 409 }
          );
        }
        return NextResponse.json(
          {
            error: 'Sieve script state changed. Reload and try again.',
            code: 'state_mismatch',
          },
          { status: 409 }
        );
      }
      throw error;
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    const unsupported = unsupportedVacationResponse(error);
    if (unsupported) {
      return unsupported;
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid request', details: error.issues }, { status: 400 });
    }
    console.error('[vacation] Error saving auto-reply state:', error);
    return NextResponse.json({ error: 'Failed to save auto-reply settings' }, { status: 500 });
  }
}
