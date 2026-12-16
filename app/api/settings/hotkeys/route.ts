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

    const key = `hotkeys:${session.accountId}`;
    const stored = await readStorage<unknown>(key, []);
    let configured = Array.isArray(stored);
    if (configured && (stored as unknown[]).length === 0) {
      // An empty list is both the missing-slot default and a list the user
      // cleared, so probe the slot once more to tell those two states apart.
      const raw = await readStorage<unknown>(key, undefined);
      configured = raw !== undefined;
    }
    // Rows saved before the payload was validated must not reach the editor: it
    // resubmits whatever it loaded, and one invalid row would fail the whole save.
    // A payload saved as something other than a list has no rows at all.
    const hotkeys = Array.isArray(stored)
      ? stored.flatMap((entry) => {
          const parsed = hotkeySchema.safeParse(entry);
          return parsed.success ? [parsed.data] : [];
        })
      : [];

    return NextResponse.json(hotkeys, {
      headers: { 'X-Hotkeys-Configured': String(configured) },
    });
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
