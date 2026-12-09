import { NextRequest, NextResponse } from 'next/server';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import {
  fileVersion,
  readStorage,
  storageFilePath,
  withStorageLock,
  writeStorage,
  StorageReadError,
} from '@/lib/storage';
import type { SavedFilter } from '@/lib/types';

/** Storage key; resolves to `filters.json` inside DATA_DIR. */
const FILTERS_STORAGE_KEY = 'filters';

/** Canonical file the storage slot lives in. */
const FILTERS_FILE = storageFilePath(FILTERS_STORAGE_KEY);

/** Location the route wrote to before it honoured DATA_DIR. */
const LEGACY_FILTERS_FILE = path.join(process.cwd(), 'data', 'filters.json');

const savedFilterSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1).max(100),
  query: z.string(),
  isPinned: z.boolean().optional(),
});

type FiltersByAccount = Record<string, SavedFilter[]>;

let legacyMigration: Promise<void> | null = null;

/**
 * Read a filters file left at the pre-DATA_DIR location.
 *
 * Returns:
 *   Filters grouped by account id, or null when the file does not exist.
 *
 * Raises:
 *   StorageReadError: The file exists but cannot be read or is not a filters
 *     map. Treating either as missing would start an empty slot next to data
 *     the migration never looked at.
 */
async function readLegacyFilters(): Promise<FiltersByAccount | null> {
  let data: string;
  try {
    data = await readFile(LEGACY_FILTERS_FILE, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    throw new StorageReadError('legacy-filters', code);
  }

  const parsed: unknown = parseLegacyFilters(data);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StorageReadError('legacy-filters', 'INVALID_FORMAT');
  }
  return parsed as FiltersByAccount;
}

/**
 * Parse a legacy filters file without letting its contents reach the logs.
 *
 * Args:
 *   data: Raw file contents.
 *
 * Returns:
 *   Parsed JSON value.
 *
 * Raises:
 *   StorageReadError: The file is not valid JSON.
 */
function parseLegacyFilters(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw new StorageReadError('legacy-filters', 'INVALID_JSON');
  }
}

/**
 * Copy filters left at the pre-DATA_DIR location into the storage slot.
 *
 * Returns without taking the lock when both paths are the same file or the
 * slot already exists; the check is repeated inside the lock, so two requests
 * starting together cannot copy the file twice or replace filters saved
 * meanwhile.
 */
async function migrateLegacyFiltersFile(): Promise<void> {
  if (path.resolve(LEGACY_FILTERS_FILE) === FILTERS_FILE) {
    return;
  }

  if ((await fileVersion(FILTERS_FILE)) !== '') {
    return;
  }

  const legacy = await readLegacyFilters();
  if (legacy === null) {
    return;
  }

  await withStorageLock(FILTERS_STORAGE_KEY, async () => {
    if ((await fileVersion(FILTERS_FILE)) !== '') {
      return;
    }
    await writeStorage(FILTERS_STORAGE_KEY, legacy);
  });
}

/**
 * Run the legacy copy at most once per process.
 *
 * A failed attempt is retried by the next request instead of being remembered.
 */
async function ensureLegacyFiltersMigrated(): Promise<void> {
  legacyMigration ??= migrateLegacyFiltersFile().catch((error) => {
    legacyMigration = null;
    throw error;
  });
  await legacyMigration;
}

async function loadFilters(accountId: string): Promise<SavedFilter[]> {
  await ensureLegacyFiltersMigrated();
  const allFilters = await readStorage<FiltersByAccount>(FILTERS_STORAGE_KEY, {});
  return allFilters[accountId] || [];
}

/**
 * Apply a change to one account's saved filters in one locked read-modify-write
 * cycle.
 *
 * The file holds every account's filters, so a stale copy written back would
 * drop the filters another request or worker added in the meantime.
 *
 * Args:
 *   accountId: Account whose filters change.
 *   mutate: Receives the account's filters and returns a result, or returns
 *     undefined to leave the file untouched.
 *
 * Returns:
 *   The mutator's result, or undefined when the file was left untouched.
 */
async function mutateFilters<T>(
  accountId: string,
  mutate: (filters: SavedFilter[]) => T | undefined
): Promise<T | undefined> {
  await ensureLegacyFiltersMigrated();

  return withStorageLock(FILTERS_STORAGE_KEY, async () => {
    const allFilters = await readStorage<FiltersByAccount>(FILTERS_STORAGE_KEY, {});
    const filters = allFilters[accountId] || [];

    const result = mutate(filters);
    if (result === undefined) {
      return undefined;
    }

    allFilters[accountId] = filters;
    await writeStorage(FILTERS_STORAGE_KEY, allFilters);
    return result;
  });
}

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
    return NextResponse.json(
      { error: 'Failed to load filters', message: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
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

    const filter = await mutateFilters<SavedFilter>(session.accountId, (filters) => {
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
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid filter data', details: error.issues }, { status: 400 });
    }
    console.error('[filters] Error saving filter:', error);
    return NextResponse.json(
      { error: 'Failed to save filter', message: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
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

    const removed = await mutateFilters<boolean>(session.accountId, (filters) => {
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
    return NextResponse.json(
      { error: 'Failed to delete filter', message: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
