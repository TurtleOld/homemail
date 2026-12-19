import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { processNewMessage } from '@/lib/process-new-message';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

const EXCLUDED_FOLDER_ROLES = new Set(['sent', 'trash', 'drafts']);

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { messageId } = body;

    if (!messageId) {
      return NextResponse.json({ error: 'Message ID required' }, { status: 400 });
    }

    const provider = getMailProviderForAccount(session.accountId);

    const message = await provider.getMessage(session.accountId, messageId);
    if (!message) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    // Only the mailboxes the server reports are trusted. A folder supplied by
    // the caller could hide the fact that the message is a draft or a sent
    // copy, and a delete rule would then remove it.
    const folderIds = message.folderIds ?? [];
    if (folderIds.length === 0) {
      return NextResponse.json({ error: 'Message folder unknown' }, { status: 400 });
    }

    const folders = await provider.getFolders(session.accountId);
    const isExcluded = folderIds.some((folderId) => {
      const role = folders.find((folder) => folder.id === folderId)?.role;
      return role !== undefined && EXCLUDED_FOLDER_ROLES.has(role);
    });

    if (isExcluded) {
      return NextResponse.json({ success: true, skipped: true });
    }

    await processNewMessage(message, session.accountId, folderIds[0], provider);

    return NextResponse.json({ success: true });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }

    console.error('[process-message] Error processing message:', error);
    return NextResponse.json({ error: 'Failed to process message' }, { status: 500 });
  }
}
