import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import type { Folder } from '@/lib/types';
import { z } from 'zod';

const FOLDER_ORDER: Record<string, number> = {
  inbox: 1,
  drafts: 2,
  sent: 3,
  spam: 4,
  trash: 5,
};

function sortFolders(folders: Folder[]): Folder[] {
  const sorted = [...folders].sort((a, b) => {
    const orderA = FOLDER_ORDER[a.role] || 999;
    const orderB = FOLDER_ORDER[b.role] || 999;
    
    if (orderA !== orderB) {
      return orderA - orderB;
    }
    
    return a.name.localeCompare(b.name);
  });
  
  return sorted;
}

export async function GET() {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const provider = getMailProviderForAccount(session.accountId);

    const folders = await provider.getFolders(session.accountId);

    if (!folders || folders.length === 0) {
      console.warn(`[folders] Empty folders array for accountId: ${session.accountId}`);
    }

    const sortedFolders = sortFolders(folders);

    return NextResponse.json(sortedFolders);
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    console.error('[folders] Error fetching folders:', error);
    
    const isConnectionError = error instanceof Error && (
      error.message.includes('ECONNREFUSED') ||
      error.message.includes('fetch failed') ||
      error.message.includes('connect')
    );

    if (isConnectionError) {
      const stalwartUrl = process.env.STALWART_BASE_URL || 'http://stalwart:8080';
      console.error(`[folders] Cannot connect to Stalwart server at ${stalwartUrl}`);
      return NextResponse.json(
        { 
          error: 'Mail server unavailable', 
          message: `Cannot connect to mail server. Please check that Stalwart is running and accessible at ${stalwartUrl}`,
          code: 'CONNECTION_ERROR'
        },
        { status: 503 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to fetch folders', message: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}

const createFolderSchema = z.object({
  name: z.string().min(1).max(255),
  parentId: z.string().optional(),
});

const deleteFolderSchema = z.object({
  folderId: z.string().min(1),
});

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const data = createFolderSchema.parse(body);

    const provider = getMailProviderForAccount(session.accountId);

    const folder = await provider.createFolder(session.accountId, data.name, data.parentId);

    return NextResponse.json(folder);
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    console.error('[folders] Error creating folder:', error);
    return NextResponse.json(
      { error: 'Failed to create folder', message: error instanceof Error ? error.message : 'Unknown error' },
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

    const { searchParams } = new URL(request.url);
    const folderId = searchParams.get('folderId');

    if (!folderId) {
      return NextResponse.json({ error: 'folderId is required' }, { status: 400 });
    }

    const provider = getMailProviderForAccount(session.accountId);

    await provider.deleteFolder(session.accountId, folderId);

    return NextResponse.json({ success: true });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    console.error('[folders] Error deleting folder:', error);
    return NextResponse.json(
      { error: 'Failed to delete folder', message: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
