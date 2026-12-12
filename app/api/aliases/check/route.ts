import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';

const aliasesCheckSchema = z.object({
  aliases: z.array(z.object({ email: z.string().email() })),
});

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    const parsed = aliasesCheckSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.issues },
        { status: 400 }
      );
    }

    const { aliases } = parsed.data;

    try {
      const provider = getMailProviderForAccount(session.accountId);
      const serverEmails = new Set(
        (await provider.getIdentityEmails(session.accountId)).map((email) => email.toLowerCase())
      );

      const results = aliases.map((alias) => {
        const emailLower = alias.email.toLowerCase();
        const exists = serverEmails.has(emailLower);

        return {
          email: alias.email,
          exists,
          message: exists
            ? 'Алиас найден на сервере как identity'
            : 'Алиас не найден на сервере. Убедитесь, что он создан в административном интерфейсе Stalwart и привязан к вашему аккаунту.',
        };
      });

      return NextResponse.json({ results });
    } catch (error) {
      logger.error('Failed to check aliases:', error);
      return NextResponse.json(
        {
          error: 'Failed to check aliases',
          message: error instanceof Error ? error.message : 'Unknown error',
          results: aliases.map((alias) => ({
            email: alias.email,
            exists: false,
            error: 'Failed to check',
          })),
        },
        { status: 500 }
      );
    }
  } catch (error) {
    logger.error('Failed to check aliases:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
