import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { loadFilters, updateFilters } from '@/lib/filters-store';
import type { SavedFilter } from '@/lib/types';

const savedFilterSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1).max(100),
  query: z.string(),
  isPinned: z.boolean().optional(),
});

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const filters = await loadFilters(session.accountId);
    return NextResponse.json(filters);
  } catch (error) {
    console.error('[filters] Error loading filters:', error);
    return NextResponse.json({ error: 'Failed to load filters' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const data = savedFilterSchema.parse(body);

    const filter = await updateFilters<SavedFilter>(session.accountId, (filters) => {
      const now = new Date();

      if (data.id) {
        const index = filters.findIndex((f) => f.id === data.id);
        if (index === -1) {
          return undefined;
        }

        const existing = filters[index];
        const updated: SavedFilter = {
          ...existing,
          name: data.name,
          query: data.query,
          isPinned: data.isPinned ?? existing.isPinned,
          updatedAt: now,
        };
        filters[index] = updated;
        return updated;
      }

      const created: SavedFilter = {
        id: `filter_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        name: data.name,
        query: data.query,
        isPinned: data.isPinned ?? false,
        createdAt: now,
        updatedAt: now,
      };
      filters.push(created);
      return created;
    });

    if (!filter) {
      return NextResponse.json({ error: 'Filter not found' }, { status: 404 });
    }

    return NextResponse.json(filter);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid filter data', details: error.issues }, { status: 400 });
    }
    console.error('[filters] Error saving filter:', error);
    return NextResponse.json({ error: 'Failed to save filter' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const searchParams = request.nextUrl.searchParams;
    const filterId = searchParams.get('id');

    if (!filterId) {
      return NextResponse.json({ error: 'Filter ID required' }, { status: 400 });
    }

    const removed = await updateFilters<boolean>(session.accountId, (filters) => {
      const remaining = filters.filter((f) => f.id !== filterId);
      if (remaining.length === filters.length) {
        return undefined;
      }

      filters.splice(0, filters.length, ...remaining);
      return true;
    });

    if (!removed) {
      return NextResponse.json({ error: 'Filter not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('[filters] Error deleting filter:', error);
    return NextResponse.json({ error: 'Failed to delete filter' }, { status: 500 });
  }
}
