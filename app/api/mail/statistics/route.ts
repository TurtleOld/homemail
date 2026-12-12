import { NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { readStorage } from '@/lib/storage';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import type { MessageFilter, MessageListItem } from '@/lib/types';
import type { MailProvider } from '@/providers/mail-provider';

const DAY_MS = 24 * 60 * 60 * 1000;
const CHART_DAYS = 30;
const PAGE_SIZE = 500;
const MAX_PAGES = 40;

/**
 * Reads every message matching a filter across all result pages.
 *
 * A single page would silently report a busy mailbox as empty beyond its limit,
 * so the counters below aggregate until the provider stops returning a cursor.
 *
 * Args:
 *   provider: Provider serving the mailbox.
 *   accountId: Account owning the mailbox.
 *   folderId: Mailbox to read.
 *   messageFilter: Period filter to apply.
 *
 * Returns:
 *   Every matching message the provider reports.
 */
async function collectPeriodMessages(
  provider: MailProvider,
  accountId: string,
  folderId: string,
  messageFilter: MessageFilter
): Promise<{ messages: MessageListItem[]; truncated: boolean }> {
  const messages: MessageListItem[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await provider.getMessages(accountId, folderId, {
      limit: PAGE_SIZE,
      cursor,
      messageFilter,
    });
    messages.push(...result.messages);

    if (!result.nextCursor) {
      return { messages, truncated: false };
    }

    cursor = result.nextCursor;
  }

  logger.warn('[Statistics] Period counters stopped at the page limit', {
    accountId,
    folderId,
    messages: messages.length,
  });

  return { messages, truncated: true };
}

export async function GET() {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const provider = getMailProviderForAccount(session.accountId);

    const folders = await provider.getFolders(session.accountId);
    const inbox = folders.find((f) => f.role === 'inbox');
    const sent = folders.find((f) => f.role === 'sent');
    const drafts = folders.find((f) => f.role === 'drafts');

    const now = new Date();
    const chartDays = Array.from({ length: CHART_DAYS }, (_, index) =>
      new Date(now.getTime() - index * DAY_MS).toISOString().split('T')[0]!
    );
    // The counters must cover exactly the days the chart shows, so the period
    // starts at the first bucket instead of a round number of days back.
    const periodStart = new Date(`${chartDays[chartDays.length - 1]}T00:00:00.000Z`);
    const periodFilter: MessageFilter = {
      filterGroup: {
        logic: 'AND',
        conditions: [{ field: 'date', operator: 'gte', value: periodStart.toISOString() }],
      },
    };

    const inboxPeriod = inbox
      ? await collectPeriodMessages(provider, session.accountId, inbox.id, periodFilter)
      : { messages: [], truncated: false };

    const sentPeriod = sent
      ? await collectPeriodMessages(provider, session.accountId, sent.id, periodFilter)
      : { messages: [], truncated: false };

    const inboxMessages = inboxPeriod.messages;
    const sentMessages = sentPeriod.messages;
    const truncated = inboxPeriod.truncated || sentPeriod.truncated;

    const messagesByDay: Record<string, { incoming: number; outgoing: number }> = {};
    for (const dateKey of chartDays) {
      messagesByDay[dateKey] = { incoming: 0, outgoing: 0 };
    }

    inboxMessages.forEach((msg) => {
      const dateKey = new Date(msg.date).toISOString().split('T')[0]!;
      if (messagesByDay[dateKey]) {
        messagesByDay[dateKey]!.incoming++;
      }
    });

    sentMessages.forEach((msg) => {
      const dateKey = new Date(msg.date).toISOString().split('T')[0]!;
      if (messagesByDay[dateKey]) {
        messagesByDay[dateKey]!.outgoing++;
      }
    });

    const topSenders: Record<string, number> = {};
    inboxMessages.forEach((msg) => {
      const sender = msg.from.email;
      topSenders[sender] = (topSenders[sender] || 0) + 1;
    });

    const topSendersList = Object.entries(topSenders)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 10)
      .map(([email, count]) => ({ email, count }));

    // Per-folder totals count a message once per mailbox it is filed in, so the
    // account total comes from one account-wide query instead.
    const totalMessages = await provider.getAccountMessageTotal(session.accountId);
    const totalUnread = inbox?.unreadCount || 0;
    const totalSent = sentMessages.length;
    const totalDrafts = drafts?.totalCount || 0;

    const messageLabels = await readStorage<Record<string, string[]>>(
      `messageLabels:${session.accountId}`,
      {}
    );

    const labels = await readStorage<any[]>(`labels:${session.accountId}`, []);
    const labelStats: Record<string, number> = {};
    labels.forEach((label) => {
      labelStats[label.id] = Object.values(messageLabels).filter((ids) => ids.includes(label.id)).length;
    });

    return NextResponse.json({
      totalMessages,
      totalUnread,
      totalSent,
      totalDrafts,
      messagesByDay: Object.entries(messagesByDay)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, counts]) => ({ date, ...counts })),
      topSenders: topSendersList,
      labelStats,
      truncated,
      folderStats: folders.map((f) => ({
        id: f.id,
        name: f.name,
        role: f.role,
        unreadCount: f.unreadCount,
      })),
    });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    logger.warn('[Statistics] Read-only statistics request failed', {
      errorType: error instanceof Error ? error.name : 'unknown',
    });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
