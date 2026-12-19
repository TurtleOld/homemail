import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

const updateFolderSchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  parentId: z.string().nullable().optional(),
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
    const data = updateFolderSchema.parse(body);
    if (data.parentId === id) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }

    const provider = getMailProviderForAccount(session.accountId);

    if (typeof provider.updateFolder === 'function') {
      const updatedFolder = await provider.updateFolder(session.accountId, id, {
        name: data.name,
        parentId: data.parentId,
      });

      return NextResponse.json(updatedFolder);
    }

    return NextResponse.json({ error: 'Folder update not supported' }, { status: 501 });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    console.error('[Folders] Error updating folder:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
