import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import {
  labelKeyword,
  loadLabels,
  removeInactiveLabelKeywords,
  withLabelMutationLock,
} from '@/lib/label-store';
import {
  clearLabelSuppression,
  confirmLabelSuppression,
  isConfirmedJmapRejection,
  leavePendingSuppressionForReconciliation,
  migrateLegacyMessageLabels,
  rollbackLabelSuppression,
  suppressLegacyLabelsForMessage,
} from '@/lib/label-migration';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import { readBodyWithLimit } from '@/lib/request-body';

const MAX_LABEL_REQUEST_BYTES = 256 * 1024;
const MAX_LABEL_IDS_PER_REQUEST = 500;
const MAX_LABEL_ID_LENGTH = 256;

const labelIdSchema = z.string().min(1).max(MAX_LABEL_ID_LENGTH);

const updateLabelsSchema = z
  .object({
    labelIds: z.array(labelIdSchema).max(MAX_LABEL_IDS_PER_REQUEST).optional(),
    addLabelIds: z.array(labelIdSchema).max(MAX_LABEL_IDS_PER_REQUEST).optional(),
    removeLabelIds: z.array(labelIdSchema).max(MAX_LABEL_IDS_PER_REQUEST).optional(),
  })
  .refine(
    (data) =>
      data.labelIds !== undefined ||
      data.addLabelIds !== undefined ||
      data.removeLabelIds !== undefined,
    { message: 'labelIds or addLabelIds/removeLabelIds is required' },
  )
  .refine(
    (data) =>
      data.labelIds === undefined ||
      (data.addLabelIds === undefined && data.removeLabelIds === undefined),
    { message: 'labelIds cannot be combined with addLabelIds/removeLabelIds' },
  );

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let accountId: string | null = null;
  let messageId: string | null = null;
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

    accountId = session.accountId;
    const { id } = await params;
    messageId = id;
    const rawBody = await readBodyWithLimit(request, MAX_LABEL_REQUEST_BYTES);
    if (rawBody === null) {
      return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
    }
    const body = JSON.parse(rawBody);
    const data = updateLabelsSchema.parse(body);
    const provider = getMailProviderForAccount(session.accountId);
    const suppressedLabelIds = new Set<string>();
    const initialLabels = await loadLabels(session.accountId);

    if (data.removeLabelIds && data.removeLabelIds.length > 0) {
      const wanted = new Set(data.removeLabelIds);
      const ids = initialLabels
        .filter((label) => wanted.has(label.id))
        .map((label) => label.id);
      if (ids.length > 0) {
        await suppressLegacyLabelsForMessage(session.accountId, id, ids);
        ids.forEach((labelId) => suppressedLabelIds.add(labelId));
      }
    }
    if (data.labelIds !== undefined) {
      const selected = new Set(data.labelIds);
      const unselected = initialLabels
        .filter((label) => !selected.has(label.id))
        .map((label) => label.id);
      if (unselected.length > 0) {
        await suppressLegacyLabelsForMessage(session.accountId, id, unselected);
        unselected.forEach((labelId) => suppressedLabelIds.add(labelId));
      }
    }

    await migrateLegacyMessageLabels(session.accountId, provider);
    await withLabelMutationLock(session.accountId, async () => {
      const labels = await loadLabels(session.accountId);
      const labelsById = new Map(labels.map((label) => [label.id, label]));
      let addIds: string[];
      let removeIds: string[];

      if (data.labelIds !== undefined) {
        const selected = new Set(data.labelIds);
        addIds = labels.filter((label) => selected.has(label.id)).map((label) => label.id);
        removeIds = labels.filter((label) => !selected.has(label.id)).map((label) => label.id);
      } else {
        addIds = (data.addLabelIds ?? []).filter((labelId) => labelsById.has(labelId));
        removeIds = (data.removeLabelIds ?? []).filter((labelId) => labelsById.has(labelId));
      }

      const newSuppressions = removeIds.filter(
        (labelId) => !suppressedLabelIds.has(labelId),
      );
      if (newSuppressions.length > 0) {
        await suppressLegacyLabelsForMessage(session.accountId, id, newSuppressions);
        newSuppressions.forEach((labelId) => suppressedLabelIds.add(labelId));
      }

      const keywordsFor = (labelIds: string[]) =>
        Array.from(
          new Set(
            labelIds
              .map((labelId) => labelsById.get(labelId))
              .filter((label): label is NonNullable<typeof label> => Boolean(label))
              .map((label) => labelKeyword(label)),
          ),
        );
      const add = keywordsFor(addIds);
      const addSet = new Set(add);
      const remove = keywordsFor(removeIds).filter((keyword) => !addSet.has(keyword));
      const suppressedIds = [...suppressedLabelIds];

      if (add.length === 0 && remove.length === 0) {
        if (suppressedIds.length > 0) {
          await rollbackLabelSuppression(session.accountId, id, suppressedIds);
        }
        return;
      }

      try {
        await provider.updateMessageKeywords(session.accountId, id, { add, remove });
      } catch (error) {
        if (suppressedIds.length > 0) {
          if (isConfirmedJmapRejection(error)) {
            await rollbackLabelSuppression(session.accountId, id, suppressedIds);
          } else {
            leavePendingSuppressionForReconciliation(session.accountId, id);
          }
        }
        throw error;
      }

      if (suppressedIds.length > 0) {
        await confirmLabelSuppression(session.accountId, id, suppressedIds);
      }
      if (addIds.length > 0) {
        await clearLabelSuppression(session.accountId, id, addIds);
      }
      await removeInactiveLabelKeywords(session.accountId, provider, id, add);
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      if (accountId && messageId) {
        leavePendingSuppressionForReconciliation(accountId, messageId);
      }
      return reauthorization;
    }

    if (accountId && messageId) {
      leavePendingSuppressionForReconciliation(accountId, messageId);
    }

    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    console.error('Error updating message labels:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
