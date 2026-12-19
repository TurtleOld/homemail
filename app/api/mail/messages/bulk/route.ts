import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import { MAX_BULK_MESSAGE_IDS } from '@/lib/mail-request-limits';
import {
  ArchiveFolderUnavailableError,
  SpamFolderUnavailableError,
} from '@/providers/stalwart-jmap/stalwart-provider';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { readBodyWithLimit } from '@/lib/request-body';

const MAX_BULK_REQUEST_BYTES = 1024 * 1024;

const bulkActionSchema = z
  .object({
    ids: z.array(z.string().min(1).max(512)).min(1).max(MAX_BULK_MESSAGE_IDS),
    action: z.enum(['markRead', 'markUnread', 'move', 'delete', 'spam', 'notSpam', 'star', 'unstar', 'markImportant', 'unmarkImportant', 'archive']),
    payload: z
      .object({
        folderId: z.string().max(512).optional(),
        sourceFolderId: z.string().max(512).optional(),
      })
      .optional(),
  })
  .refine((data) => data.action !== 'move' || Boolean(data.payload?.folderId?.trim()), {
    message: 'A move needs the id of the destination folder in payload.folderId',
    path: ['payload', 'folderId'],
  });

export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const clientIp = getClientIp(request);
  const rateLimit = checkRateLimit(
    `${session.accountId}:${clientIp}`,
    'bulk',
    request,
    clientIp
  );

  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests', resetAt: rateLimit.resetAt },
      { status: 429 }
    );
  }

  try {
    const rawBody = await readBodyWithLimit(request, MAX_BULK_REQUEST_BYTES);
    if (rawBody === null) {
      return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    const action = bulkActionSchema.parse(body);

    const provider = getMailProviderForAccount(session.accountId);
    await provider.bulkUpdateMessages(session.accountId, action);

    return NextResponse.json({ success: true });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }

    // The account has nowhere to archive to: the client shows this instead of a
    // server failure, since retrying the same request cannot help.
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

    // The account has no Spam folder: the client must know the message never
    // left its mailbox instead of treating the action as applied.
    if (error instanceof SpamFolderUnavailableError) {
      return NextResponse.json(
        {
          error: 'Spam folder unavailable',
          message: error.message,
          code: 'spam_folder_unavailable',
        },
        { status: 409 }
      );
    }
    
    const { logger } = await import('@/lib/logger');
    logger.error('Error in bulk messages operation:', {
      accountId: session?.accountId,
      action: (error as any)?.action || 'unknown',
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
