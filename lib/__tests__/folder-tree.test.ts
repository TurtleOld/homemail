/**
 * Folder ordering and nested folder tree.
 *
 * Folders arrive as one flat list with parentId and sortOrder; the sidebar
 * and the settings tree both need the same system order, sibling order and
 * hierarchy.
 */

import { describe, expect, it } from 'vitest';
import { compareFolders } from '@/lib/folder-order';
import { buildFolderTree } from '@/lib/folder-tree';
import type { Folder } from '@/lib/types';

function folder(overrides: Partial<Folder> & Pick<Folder, 'id' | 'name' | 'role'>): Folder {
  return { unreadCount: 0, totalCount: 0, ...overrides };
}

describe('compareFolders', () => {
  it('orders system folders with archive before spam and trash', () => {
    const folders = [
      folder({ id: 'trash', name: 'Trash', role: 'trash' }),
      folder({ id: 'spam', name: 'Spam', role: 'spam' }),
      folder({ id: 'archive', name: 'Archive', role: 'archive' }),
      folder({ id: 'sent', name: 'Sent', role: 'sent' }),
      folder({ id: 'drafts', name: 'Drafts', role: 'drafts' }),
      folder({ id: 'inbox', name: 'Inbox', role: 'inbox' }),
      folder({ id: 'custom', name: 'Projects', role: 'custom' }),
    ];

    expect([...folders].sort(compareFolders).map((entry) => entry.role)).toEqual([
      'inbox',
      'drafts',
      'sent',
      'archive',
      'spam',
      'trash',
      'custom',
    ]);
  });

  it('orders custom siblings by sortOrder and then by name', () => {
    const folders = [
      folder({ id: 'c', name: 'Beta', role: 'custom', sortOrder: 2 }),
      folder({ id: 'a', name: 'Alpha', role: 'custom', sortOrder: 1 }),
      folder({ id: 'b', name: 'Gamma', role: 'custom', sortOrder: 2 }),
    ];

    expect([...folders].sort(compareFolders).map((entry) => entry.id)).toEqual(['a', 'c', 'b']);
  });
});

describe('buildFolderTree', () => {
  it('nests children under their parent and orders siblings by sortOrder', () => {
    const tree = buildFolderTree([
      folder({ id: 'root', name: 'Projects', role: 'custom', sortOrder: 1 }),
      folder({ id: 'later', name: 'Zeta', role: 'custom', parentId: 'root', sortOrder: 2 }),
      folder({ id: 'earlier', name: 'Alpha', role: 'custom', parentId: 'root', sortOrder: 1 }),
      folder({ id: 'nested', name: 'Child', role: 'custom', parentId: 'later', sortOrder: 1 }),
    ]);

    expect(tree.map((node) => node.id)).toEqual(['root']);
    expect(tree[0]!.children.map((node) => node.id)).toEqual(['earlier', 'later']);
    expect(tree[0]!.children[1]!.children.map((node) => node.id)).toEqual(['nested']);
  });

  it('keeps a folder whose parent is missing at the top level', () => {
    const tree = buildFolderTree([
      folder({ id: 'orphan', name: 'Orphan', role: 'custom', parentId: 'missing' }),
    ]);

    expect(tree.map((node) => node.id)).toEqual(['orphan']);
  });

  it('keeps system role order even when sortOrder contradicts it', () => {
    const tree = buildFolderTree([
      folder({ id: 'archive', name: 'Archive', role: 'archive', sortOrder: 1 }),
      folder({ id: 'sent', name: 'Sent', role: 'sent', sortOrder: 9 }),
      folder({ id: 'inbox', name: 'Inbox', role: 'inbox', sortOrder: 5 }),
    ]);

    expect(tree.map((node) => node.id)).toEqual(['inbox', 'sent', 'archive']);
  });

  it('lifts cyclic folders to the top level and keeps their descendants', () => {
    const tree = buildFolderTree([
      folder({ id: 'a', name: 'A', role: 'custom', parentId: 'b' }),
      folder({ id: 'b', name: 'B', role: 'custom', parentId: 'a' }),
      folder({ id: 'child', name: 'Child', role: 'custom', parentId: 'b', sortOrder: 1 }),
    ]);

    expect(tree.map((node) => node.id).sort()).toEqual(['a', 'b']);
    expect(tree.find((node) => node.id === 'b')!.children.map((node) => node.id)).toEqual([
      'child',
    ]);
    expect(tree.find((node) => node.id === 'a')!.children).toEqual([]);
  });
});
