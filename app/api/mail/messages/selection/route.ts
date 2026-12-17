import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { FilterQueryParser, resolveQuerySearch } from '@/lib/filter-parser';
import { hasTagsCondition, loadLabels, resolveLabelSearchFilter } from '@/lib/label-store';
import { waitForLegacyMessageLabelsMigration } from '@/lib/label-migration';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import type { FilterGroup, MessageFilter } from '@/lib/types';

const querySchema = z.object({
  folderId: z.string(),
  q: z.string().optional(),
  messageFilter: z.string().optional(),
});

export async function GET(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const params = querySchema.parse({
      folderId: searchParams.get('folderId'),
      q: searchParams.get('q') || undefined,
      messageFilter: searchParams.get('messageFilter') || undefined,
    });

    let messageFilter: MessageFilter | undefined;
    if (params.messageFilter) {
      try {
        const parsed = JSON.parse(params.messageFilter);
        if (parsed.filterGroup || parsed.quickFilter || parsed.securityFilter) {
          messageFilter = parsed as MessageFilter;
        } else {
          messageFilter = { filterGroup: parsed as FilterGroup };
        }
      } catch {
        const parsed = FilterQueryParser.parse(params.messageFilter);
        messageFilter = {
          filterGroup: parsed.filterGroup,
          quickFilter: parsed.quickFilter,
        };
      }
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
