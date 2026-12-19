import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import {
  clearLabelDeleting,
  labelKeyword,
  markLabelDeleting,
  removeLabel,
  updateLabel,
  withLabelMutationLock,
} from '@/lib/label-store';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

const updateLabelSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
});

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    const body = await request.json();
    const data = updateLabelSchema.parse(body);
    const updated = await updateLabel(session.accountId, id, data);

    if (!updated) {
      return NextResponse.json({ error: 'Label not found' }, { status: 404 });
    }

    return NextResponse.json(updated);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    console.error('Error updating label:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    await withLabelMutationLock(session.accountId, async () => {
      const label = await markLabelDeleting(session.accountId, id);
      if (!label) {
        return;
      }

      try {
        const provider = getMailProviderForAccount(session.accountId);
        await provider.removeKeywordFromMessages(session.accountId, labelKeyword(label));
        await removeLabel(session.accountId, id);
      } catch (error) {
        try {
          await clearLabelDeleting(session.accountId, id);
        } catch (restoreError) {
          console.error('Error restoring label after failed deletion:', restoreError);
        }
        throw error;
      }
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    console.error('Error deleting label:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
