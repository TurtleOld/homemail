/**
 * Folder listing and creation route behaviour.
 *
 * The route is what turns the server mailbox list into the ordered folder
 * list of the mail workspace and settings, including the archive folder and
 * nested folders.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Folder } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  getFolders: vi.fn(),
  createFolder: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));

import { GET, POST } from '@/app/api/mail/folders/route';

describe('mail folders route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders: mocks.getFolders,
      createFolder: mocks.createFolder,
    });
  });

  it('orders the archive folder between sent and spam and keeps sortOrder', async () => {
    const folders: Folder[] = [
      { id: 'trash', name: 'Trash', role: 'trash', unreadCount: 0, totalCount: 0 },
      { id: 'spam', name: 'Spam', role: 'spam', unreadCount: 0, totalCount: 0 },
      { id: 'archive', name: 'Archive', role: 'archive', unreadCount: 0, totalCount: 0 },
      { id: 'sent', name: 'Sent', role: 'sent', unreadCount: 0, totalCount: 0 },
      { id: 'drafts', name: 'Drafts', role: 'drafts', unreadCount: 0, totalCount: 0 },
      { id: 'inbox', name: 'Inbox', role: 'inbox', unreadCount: 0, totalCount: 0 },
      {
        id: 'child',
        name: 'Child',
        role: 'custom',
        unreadCount: 0,
        totalCount: 0,
        parentId: 'projects',
        sortOrder: 2,
      },
      { id: 'projects', name: 'Projects', role: 'custom', unreadCount: 0, totalCount: 0, sortOrder: 1 },
    ];
    mocks.getFolders.mockResolvedValue(folders);

    const response = await GET();
    const body = (await response.json()) as Folder[];

    expect(response.status).toBe(200);
    expect(body.map((folder) => folder.id)).toEqual([
      'inbox',
      'drafts',
      'sent',
      'archive',
      'spam',
      'trash',
      'projects',
      'child',
    ]);
    expect(body.find((folder) => folder.id === 'child')).toMatchObject({
      parentId: 'projects',
      sortOrder: 2,
    });
  });

  it('rejects whitespace-only folder names and a folder set as its own parent', async () => {
    const { PUT } = await import('@/app/api/mail/folders/[id]/route');
    mocks.getMailProviderForAccount.mockReturnValue({
      getFolders: mocks.getFolders,
      createFolder: mocks.createFolder,
      updateFolder: vi.fn(),
    });

    const blankResponse = await POST(
      new NextRequest('https://app.example.test/api/mail/folders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '   ' }),
      })
    );
    expect(blankResponse.status).toBe(400);
    expect(mocks.createFolder).not.toHaveBeenCalled();

    const selfParentResponse = await PUT(
      new NextRequest('https://app.example.test/api/mail/folders/folder-1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Folder', parentId: 'folder-1' }),
      }),
      { params: Promise.resolve({ id: 'folder-1' }) }
    );
    expect(selfParentResponse.status).toBe(400);
  });

  it('passes the parent folder when creating a subfolder', async () => {
    mocks.createFolder.mockResolvedValue({
      id: 'child-new',
      name: 'Child',
      role: 'custom',
      unreadCount: 0,
      totalCount: 0,
      parentId: 'projects',
    });

    const response = await POST(
      new NextRequest('https://app.example.test/api/mail/folders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Child', parentId: 'projects' }),
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.createFolder).toHaveBeenCalledWith('account-1', 'Child', 'projects');
  });
});
