import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { readStorage, writeStorage } from '@/lib/storage';

const hotkeySchema = z.object({
  id: z.string().min(1),
  action: z.string(),
  // A cleared binding is a state the editor can save, so an empty string stays valid.
  keys: z.string(),
  enabled: z.boolean(),
});

const hotkeysBodySchema = z.object({
  hotkeys: z.array(hotkeySchema),
});

export type CustomHotkey = z.infer<typeof hotkeySchema>;

export async function GET() {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const stored = await readStorage<unknown>(`hotkeys:${session.accountId}`, []);
    // Rows saved before the payload was validated must not reach the editor: it
    // resubmits whatever it loaded, and one invalid row would fail the whole save.
    // A payload saved as something other than a list has no rows at all, and the
    // editor then shows its own defaults.
    const hotkeys = Array.isArray(stored)
      ? stored.flatMap((entry) => {
          const parsed = hotkeySchema.safeParse(entry);
          return parsed.success ? [parsed.data] : [];
        })
      : [];

    return NextResponse.json(hotkeys);
  } catch (error) {
    console.error('Error fetching hotkeys:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    const parsed = hotkeysBodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.issues },
        { status: 400 }
      );
    }

    await writeStorage(`hotkeys:${session.accountId}`, parsed.data.hotkeys);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error saving hotkeys:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
