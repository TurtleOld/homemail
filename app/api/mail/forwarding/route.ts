import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { validateEmail } from '@/lib/email-validator';
import {
  ForwardingScriptConflictError,
  applyForwardingSettings,
  getForwardingState,
} from '@/lib/mail-forwarding';
import { UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-capabilities';
import { SieveStateMismatchError } from '@/providers/mail-provider';

const UNSUPPORTED_MESSAGE = 'Forwarding is not supported by this server';

function unsupportedForwardingResponse(error: unknown): NextResponse | null {
  if (!(error instanceof UnsupportedCapabilityError)) return null;
  return NextResponse.json({ error: UNSUPPORTED_MESSAGE }, { status: 501 });
}

const forwardingSchema = z
  .object({
    enabled: z.boolean(),
    email: z.string().optional(),
    keepCopy: z.boolean().optional(),
    confirmSwitchActiveScriptId: z.string().optional(),
  })
  .superRefine((data, context) => {
    if (!data.enabled) return;
    const email = data.email?.trim() ?? '';
    if (!email) {
      context.addIssue({
        code: 'custom',
        path: ['email'],
        message: 'Forwarding email is required',
      });
      return;
    }
    if (!validateEmail(email).valid) {
      context.addIssue({
        code: 'custom',
        path: ['email'],
        message: 'Invalid email',
      });
    }
  });

export async function GET(_request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const provider = getMailProviderForAccount(session.accountId);
    const state = await getForwardingState(session.accountId, provider);
    return NextResponse.json(state);
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    const unsupported = unsupportedForwardingResponse(error);
    if (unsupported) {
      return unsupported;
    }

    console.error('[forwarding] Error loading forwarding state:', error);
    return NextResponse.json({ error: 'Failed to load forwarding settings' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const data = forwardingSchema.parse(body);

    const provider = getMailProviderForAccount(session.accountId);
    try {
      const state = await applyForwardingSettings(session.accountId, provider, data);
      return NextResponse.json(state);
    } catch (error) {
      if (error instanceof SieveStateMismatchError) {
        const currentState = await getForwardingState(session.accountId, provider).catch(
          () => null
        );
        return NextResponse.json(
          {
            error: 'Sieve script state changed. Reload and try again.',
            code: 'state_mismatch',
            state: currentState,
          },
          { status: 409 }
        );
      }
      throw error;
    }
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    const unsupported = unsupportedForwardingResponse(error);
    if (unsupported) {
      return unsupported;
    }
    if (error instanceof ForwardingScriptConflictError) {
      return NextResponse.json(
        {
          error: 'Another Sieve script is active',
          code: 'active_script_conflict',
          activeScript: error.activeScript,
        },
        { status: 409 }
      );
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid request', details: error.issues }, { status: 400 });
    }

    console.error('[forwarding] Error saving forwarding settings:', error);
    return NextResponse.json({ error: 'Failed to save forwarding settings' }, { status: 500 });
  }
}
