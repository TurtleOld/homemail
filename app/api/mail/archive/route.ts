import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { ArchiveFolderUnavailableError } from '@/providers/stalwart-jmap/stalwart-provider';
import type { MessageFilter } from '@/lib/types';

const DAY_MS = 24 * 60 * 60 * 1000;
const ARCHIVE_PAGE_SIZE = 500;

export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json();
    const { folderId, days } = body;

    if (!folderId || !days || typeof days !== 'number') {
      return NextResponse.json({ error: 'folderId and days required' }, { status: 400 });
    }

    const provider = getMailProviderForAccount(session.accountId);

    const archiveDate = new Date(
      Math.floor((Date.now() - days * DAY_MS) / 1000) * 1000
    );
    const messageFilter: MessageFilter = {
      filterGroup: {
        logic: 'AND',
        conditions: [
          {
            field: 'date',
            operator: 'lt',
            value: archiveDate.toISOString(),
          },
        ],
      },
    };

    const messageIds = new Set<string>();
    let cursor: string | undefined;
    let hasMore = true;

    while (hasMore) {
      const page = await provider.getMessages(session.accountId, folderId, {
        limit: ARCHIVE_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
        messageFilter,
      });

      for (const message of page?.messages ?? []) {
        if (message.date !== undefined) {
          const messageDate = new Date(message.date).getTime();
          if (!Number.isNaN(messageDate) && messageDate >= archiveDate.getTime()) {
            continue;
          }
        }
        messageIds.add(message.id);
      }

      cursor = page?.nextCursor;
      hasMore = Boolean(cursor);
    }

    if (messageIds.size === 0) {
      return NextResponse.json({ archived: 0, message: 'No messages to archive' });
    }

    const ids = Array.from(messageIds);
    await provider.bulkUpdateMessages(session.accountId, {
      ids,
      action: 'archive',
      payload: { sourceFolderId: folderId },
    });

    return NextResponse.json({ archived: ids.length });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }

    if (error instanceof ArchiveFolderUnavailableError) {
      return NextResponse.json(
        {
          error: 'Archive folder unavailable',
          message: error.message,
          code: 'archive_folder_unavailable',
        },
        { status: 409 }
      );
    }

    console.error('[Archive] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
