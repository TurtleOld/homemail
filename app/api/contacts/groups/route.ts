import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { readStorage, writeStorage, withStorageLock } from '@/lib/storage';
import { getAccountAccentColor } from '@/lib/settings-store';
import type { ContactGroup } from '@/lib/types';

const groupSchema = z.object({
  name: z.string().min(1).max(100),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
});

export async function GET() {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const groups = await readStorage<ContactGroup[]>(`contactGroups:${session.accountId}`, []);

    return NextResponse.json(groups);
  } catch (error) {
    console.error('Error fetching contact groups:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const data = groupSchema.parse(body);

    const key = `contactGroups:${session.accountId}`;

    return await withStorageLock(key, async () => {
      const groups = await readStorage<ContactGroup[]>(key, []);

      const newGroup: ContactGroup = {
        id: `group_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`,
        name: data.name,
        color: data.color || (await getAccountAccentColor(session.accountId)),
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      groups.push(newGroup);
      await writeStorage(key, groups);

      return NextResponse.json(newGroup);
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    console.error('Error creating contact group:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
