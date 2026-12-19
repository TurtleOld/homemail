import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { getAccountAccentColor } from '@/lib/settings-store';
import {
  createLabel,
  loadLabels,
  waitForDeletingLabelResume,
} from '@/lib/label-store';
import { waitForLegacyMessageLabelsMigration } from '@/lib/label-migration';
import type { Label } from '@/lib/types';

const labelSchema = z.object({
  name: z.string().trim().min(1).max(100),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
});

export async function GET() {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const provider = getMailProviderForAccount(session.accountId);
    await Promise.all([
      waitForLegacyMessageLabelsMigration(session.accountId, provider),
      waitForDeletingLabelResume(session.accountId, provider),
    ]);
    const labels = await loadLabels(session.accountId);

    return NextResponse.json(labels);
  } catch (error) {
    console.error('Error fetching labels:', error);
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
    const data = labelSchema.parse(body);
    const color = data.color || (await getAccountAccentColor(session.accountId));
    const newLabel: Label = await createLabel(session.accountId, {
      name: data.name,
      color,
    });

    return NextResponse.json(newLabel);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    console.error('Error creating label:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
