import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { readStorage, writeStorage, withStorageLock } from '@/lib/storage';
import { normalizeHttpsUrl } from '@/lib/url-validator';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';
import type { EmailSubscription, MessageDetail } from '@/lib/types';

const MAX_MESSAGE_IDS = 200;
const PROCESSED_MESSAGES_KEY_PREFIX = 'subscriptionsProcessed';
const MAX_PROCESSED_MESSAGES = 10_000;

/**
 * Builds the storage key holding the message ids already analyzed.
 *
 * Args:
 *   accountId: Account the ids belong to.
 *
 * Returns:
 *   Storage key of the account's processed message ids.
 */
function processedMessagesKey(accountId: string): string {
  return `${PROCESSED_MESSAGES_KEY_PREFIX}:${accountId}`;
}

/**
 * Reads a stored processed-message map.
 *
 * Args:
 *   raw: Value read from storage.
 *
 * Returns:
 *   Message id to the time it was processed, with malformed entries dropped.
 */
function readProcessedIds(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  const result: Record<string, number> = {};
  for (const [messageId, processedAt] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof processedAt === 'number') {
      result[messageId] = processedAt;
    }
  }
  return result;
}

/**
 * Tells whether a message carries a real List-Unsubscribe header.
 *
 * Args:
 *   message: Message to inspect.
 *
 * Returns:
 *   True when the header is present and not blank.
 */
function hasListUnsubscribe(message: MessageDetail): boolean {
  const headers = message.headers || {};
  const header = headers['list-unsubscribe'] ?? headers['List-Unsubscribe'];
  return typeof header === 'string' && header.trim().length > 0;
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { messageIds } = body as { messageIds: string[] };

    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      return NextResponse.json({ error: 'messageIds required' }, { status: 400 });
    }

    if (messageIds.length > MAX_MESSAGE_IDS) {
      return NextResponse.json({ error: 'Too many messageIds' }, { status: 400 });
    }

    const provider = getMailProviderForAccount(session.accountId);

    // Fetching the messages is slow and touches no stored state, so it stays
    // outside the lock; only the read-modify-write of the subscription list
    // needs to be serialized.
    const messages: MessageDetail[] = [];
    const requestedIds = new Set<string>();
    for (const messageId of messageIds) {
      if (requestedIds.has(messageId)) continue;
      requestedIds.add(messageId);
      try {
        const message = await provider.getMessage(session.accountId, messageId);
        if (message) messages.push(message);
      } catch (error) {
        if (error instanceof OAuthReauthorizationRequiredError) throw error;
        console.error(`Error processing message ${messageId}:`, error);
      }
    }

    const storageKey = `subscriptions:${session.accountId}`;
    const processedKey = processedMessagesKey(session.accountId);

    return await withStorageLock([storageKey, processedKey], async () => {
      const subscriptions = await readStorage<EmailSubscription[]>(storageKey, []);
      const processedIds = readProcessedIds(await readStorage(processedKey, {}));

      const subscriptionMap = new Map<string, EmailSubscription>();
      subscriptions.forEach((sub) => {
        subscriptionMap.set(sub.senderEmail.toLowerCase(), sub);
      });

      const detected: EmailSubscription[] = [];

      for (const message of messages) {
        if (!hasListUnsubscribe(message) || processedIds[message.id]) {
          continue;
        }

        const senderEmail = message.from.email.toLowerCase();
        const existing = subscriptionMap.get(senderEmail);

        const unsubscribeUrl = extractUnsubscribeUrl(message);
        const listUnsubscribe = extractListUnsubscribe(message);

        if (existing) {
          existing.messageCount += 1;
          existing.lastMessageDate =
            new Date(message.date).getTime() > new Date(existing.lastMessageDate).getTime()
              ? message.date
              : existing.lastMessageDate;
          if (unsubscribeUrl && (!existing.unsubscribeUrl || !normalizeHttpsUrl(existing.unsubscribeUrl))) {
            existing.unsubscribeUrl = unsubscribeUrl;
          }
          if (listUnsubscribe && !existing.listUnsubscribe) {
            existing.listUnsubscribe = listUnsubscribe;
          }
          existing.updatedAt = new Date();
        } else {
          const newSubscription: EmailSubscription = {
            id: `sub_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
            senderEmail: message.from.email,
            senderName: message.from.name,
            unsubscribeUrl,
            listUnsubscribe,
            lastMessageDate: message.date,
            messageCount: 1,
            isActive: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          subscriptionMap.set(senderEmail, newSubscription);
          detected.push(newSubscription);
        }

        processedIds[message.id] = Date.now();
      }

      const updatedSubscriptions = Array.from(subscriptionMap.values());
      await writeStorage(storageKey, updatedSubscriptions);

      const cappedProcessed = Object.entries(processedIds)
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_PROCESSED_MESSAGES);
      await writeStorage(processedKey, Object.fromEntries(cappedProcessed));

      return NextResponse.json({
        success: true,
        detected: detected.length,
        total: updatedSubscriptions.length,
      });
    });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    console.error('Error detecting subscriptions:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * Extracts the HTTPS unsubscribe link from a `List-Unsubscribe` header.
 *
 * Args:
 *   message: Message to read the header from.
 *
 * Returns:
 *   The first `https:` link in the header, or undefined when it carries none.
 */
function extractUnsubscribeUrl(message: MessageDetail): string | undefined {
  const headers = message.headers || {};
  const unsubscribeHeader = headers['list-unsubscribe'] || headers['List-Unsubscribe'];
  if (typeof unsubscribeHeader !== 'string') return undefined;
  const candidates = [
    ...Array.from(unsubscribeHeader.matchAll(/<([^>]+)>/g), (match) => match[1]),
    unsubscribeHeader.trim(),
  ];
  for (const candidate of candidates) {
    const normalized = normalizeHttpsUrl(candidate);
    if (normalized) return normalized;
  }
  return undefined;
}

function extractListUnsubscribe(message: MessageDetail): string | undefined {
  const headers = message.headers || {};
  const listUnsubscribe = headers['list-unsubscribe-post'] || headers['List-Unsubscribe-Post'];
  return typeof listUnsubscribe === 'string' ? listUnsubscribe : undefined;
}
