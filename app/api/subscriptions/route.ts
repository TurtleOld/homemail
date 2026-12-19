import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { readStorage, writeStorage, withStorageLock } from '@/lib/storage';
import { normalizeHttpsUrl } from '@/lib/url-validator';
import { z } from 'zod';
import type { EmailSubscription } from '@/lib/types';

export async function GET() {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const subscriptions = await readStorage<EmailSubscription[]>(
      `subscriptions:${session.accountId}`,
      []
    );

    // Stored links come from message headers, so only a link the browser can
    // safely open is handed to the client.
    return NextResponse.json(
      subscriptions.map((sub) => ({
        ...sub,
        unsubscribeUrl:
          typeof sub.unsubscribeUrl === 'string'
            ? normalizeHttpsUrl(sub.unsubscribeUrl) ?? undefined
            : undefined,
      }))
    );
  } catch (error) {
    console.error('Error fetching subscriptions:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

const unsubscribeSchema = z.object({
  subscriptionIds: z.array(z.string()),
});

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const data = unsubscribeSchema.parse(body);

    const storageKey = `subscriptions:${session.accountId}`;

    return await withStorageLock(storageKey, async () => {
      const subscriptions = await readStorage<EmailSubscription[]>(storageKey, []);

      const updatedSubscriptions: EmailSubscription[] = [];
      let markedCount = 0;

      for (const sub of subscriptions) {
        if (data.subscriptionIds.includes(sub.id)) {
          if (sub.isActive) markedCount += 1;
          updatedSubscriptions.push({ ...sub, isActive: false, updatedAt: new Date() });
        } else {
          updatedSubscriptions.push(sub);
        }
      }

      await writeStorage(storageKey, updatedSubscriptions);

      // The unsubscribe request belongs to the browser: calling it from the
      // server turns any List-Unsubscribe header into an SSRF primitive.
      const unsubscribeUrls = updatedSubscriptions
        .filter((sub) => data.subscriptionIds.includes(sub.id))
        .map((sub) => (sub.unsubscribeUrl ? normalizeHttpsUrl(sub.unsubscribeUrl) : null))
        .filter((url): url is string => url !== null);

      return NextResponse.json({
        success: true,
        unsubscribed: markedCount,
        unsubscribeUrls,
      });
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    console.error('Error unsubscribing:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
