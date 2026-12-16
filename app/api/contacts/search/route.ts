import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { runStorageRead } from '@/lib/database';
import { searchContactsIndex } from '@/lib/contacts-index';
import type { Contact } from '@/lib/types';

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const searchParams = request.nextUrl.searchParams;
    const query = searchParams.get('q') || '';

    if (!query || query.length < 1) {
      return NextResponse.json([]);
    }

    const contacts = await runStorageRead((db) =>
      searchContactsIndex(db, session.accountId, query, 10),
    );

    return NextResponse.json(contacts);
  } catch (error) {
    console.error('Error searching contacts:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
