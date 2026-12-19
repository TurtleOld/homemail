import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { FilterQueryParser, resolveQuerySearch } from '@/lib/filter-parser';
import {
  labelsFromKeywords,
  loadLabels,
  resolveLabelSearchFilter,
} from '@/lib/label-store';
import { waitForLegacyMessageLabelsMigration } from '@/lib/label-migration';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { messageFilterSchema } from '@/lib/message-filter-schema';
import type { MessageFilter } from '@/lib/types';

const querySchema = z.object({
  folderId: z.string(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  q: z.string().optional(),
  filter: z.enum(['unread', 'starred', 'attachments']).optional(),
  messageFilter: z.string().min(1).optional(),
});

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
      const searchParams = request.nextUrl.searchParams;
      const rawMessageFilter = searchParams.get('messageFilter');
      const params = querySchema.parse({
        folderId: searchParams.get('folderId'),
        cursor: searchParams.get('cursor') || undefined,
        limit: searchParams.get('limit') || undefined,
        q: searchParams.get('q') || undefined,
        filter: searchParams.get('filter') || undefined,
        messageFilter: rawMessageFilter === null ? undefined : rawMessageFilter,
      });

      let messageFilter: MessageFilter | undefined;
      if (params.messageFilter !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(params.messageFilter);
        } catch {
          return NextResponse.json(
            { error: 'Invalid query parameters', details: [{ message: 'messageFilter must be valid JSON' }] },
            { status: 400 }
          );
        }
        const looksLikeGroup =
          typeof parsed === 'object' &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          ('logic' in parsed || 'conditions' in parsed);
        messageFilter = messageFilterSchema.parse(
          looksLikeGroup ? { filterGroup: parsed } : parsed
        );
      }
      const search = resolveQuerySearch(params.q, messageFilter);

      const provider = getMailProviderForAccount(session.accountId);
      await waitForLegacyMessageLabelsMigration(session.accountId, provider);
      const labels = await loadLabels(session.accountId);
      const resolvedMessageFilter = resolveLabelSearchFilter(search.messageFilter, labels);

      const result = await provider.getMessages(session.accountId, params.folderId, {
        cursor: params.cursor,
        limit: params.limit,
        q: search.q,
        filter: params.filter,
        messageFilter: resolvedMessageFilter,
      });

      if (result?.messages) {
        for (const message of result.messages) {
          message.labels = labelsFromKeywords(message.keywords, labels);
        }
      }
      
      if (!result || !result.messages || result.messages.length === 0) {
        console.warn(`[messages] Empty messages array for accountId: ${session.accountId}, folderId: ${params.folderId}`);
      }

      return NextResponse.json(result);
    } catch (error) {
      const reauthorization = oauthReauthorizationResponse(error);
      if (reauthorization) {
        return reauthorization;
      }

      if (error instanceof z.ZodError) {
        return NextResponse.json({ error: 'Invalid query parameters', details: error.issues }, { status: 400 });
      }
      console.error('[messages] Error fetching messages:', error);
      
      const isConnectionError = error instanceof Error && (
        error.message.includes('ECONNREFUSED') ||
        error.message.includes('fetch failed') ||
        error.message.includes('connect')
      );

      if (isConnectionError) {
        const stalwartUrl = process.env.STALWART_BASE_URL || 'http://stalwart:8080';
        console.error(`[messages] Cannot connect to Stalwart server at ${stalwartUrl}`);
        return NextResponse.json(
          {
            error: 'Mail server unavailable',
            code: 'CONNECTION_ERROR'
          },
          { status: 503 }
        );
      }

      return NextResponse.json({ error: 'Failed to fetch messages' }, { status: 500 });
    }
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    console.error('[messages] Unexpected error:', error);
    
    const isConnectionError = error instanceof Error && (
      error.message.includes('ECONNREFUSED') ||
      error.message.includes('fetch failed') ||
      error.message.includes('connect')
    );

    if (isConnectionError) {
      const stalwartUrl = process.env.STALWART_BASE_URL || 'http://stalwart:8080';
      console.error(`[messages] Cannot connect to Stalwart server at ${stalwartUrl}`);
      return NextResponse.json(
        {
          error: 'Mail server unavailable',
          code: 'CONNECTION_ERROR'
        },
        { status: 503 }
      );
    }

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
