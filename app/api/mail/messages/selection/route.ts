import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { resolveQuerySearch } from '@/lib/filter-parser';
import { hasTagsCondition, loadLabels, resolveLabelSearchFilter } from '@/lib/label-store';
import { waitForLegacyMessageLabelsMigration } from '@/lib/label-migration';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { messageFilterSchema } from '@/lib/message-filter-schema';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import type { MessageFilter } from '@/lib/types';

const querySchema = z.object({
  folderId: z.string(),
  q: z.string().optional(),
  messageFilter: z.string().min(1).optional(),
});

export async function GET(request: NextRequest) {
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

  try {
    const searchParams = request.nextUrl.searchParams;
    const rawMessageFilter = searchParams.get('messageFilter');
    const params = querySchema.parse({
      folderId: searchParams.get('folderId'),
      q: searchParams.get('q') || undefined,
      messageFilter: rawMessageFilter === null ? undefined : rawMessageFilter,
    });

    let messageFilter: MessageFilter | undefined;
    if (params.messageFilter !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(params.messageFilter);
      } catch {
        return NextResponse.json(
          {
            error: 'Invalid query parameters',
            details: [{ message: 'messageFilter must be valid JSON' }],
          },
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

    const provider =
      getMailProviderForAccount(session.accountId);
    let resolvedMessageFilter = search.messageFilter;
    if (hasTagsCondition(resolvedMessageFilter?.filterGroup)) {
      await waitForLegacyMessageLabelsMigration(session.accountId, provider);
      resolvedMessageFilter = resolveLabelSearchFilter(
        resolvedMessageFilter,
        await loadLabels(session.accountId),
      );
    }

    const ids = await provider.getMessageIds(session.accountId, params.folderId, {
      q: search.q,
      messageFilter: resolvedMessageFilter,
    });

    return NextResponse.json({ ids, total: ids.length });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid query parameters', details: error.issues },
        { status: 400 }
      );
    }

    console.error('[messages/selection] Error collecting selection:', error);
    return NextResponse.json({ error: 'Failed to collect selection' }, { status: 500 });
  }
}
