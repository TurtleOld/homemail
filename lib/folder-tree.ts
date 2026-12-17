import type { Folder } from '@/lib/types';
import { compareFolders } from '@/lib/folder-order';

export type FolderNode = Folder & { children: FolderNode[] };

/**
 * Tells whether a folder takes part in a parentId cycle.
 *
 * A folder leading into a cycle without being part of it keeps its parent
 * link, so only the nodes of the cycle itself are lifted to the top level.
 *
 * Args:
 *   folderId: Folder to inspect.
 *   parentById: Resolved parent id of every known folder.
 *
 * Returns:
 *   True when walking parent links from this folder returns to itself.
 */
function isFolderInCycle(folderId: string, parentById: Map<string, string | undefined>): boolean {
  const seen = new Set<string>();
  let current: string | undefined = folderId;
  while (current) {
    if (seen.has(current)) {
      return current === folderId;
    }
    seen.add(current);
    current = parentById.get(current);
  }
  return false;
}

/**
 * Sorts sibling folder nodes by the shared folder order, so system roles
 * keep their order regardless of the server sortOrder and custom siblings
 * follow sortOrder and name.
 *
 * Args:
 *   nodes: Sibling nodes to sort in place.
 */
function sortSiblings(nodes: FolderNode[]): void {
  nodes.sort(compareFolders);
  for (const node of nodes) {
    sortSiblings(node.children);
  }
}

/**
 * Builds the nested folder tree from the flat folder list of an account.
 *
 * Cyclic parent links are broken by lifting the cycle nodes to the top
 * level, so neither the folders nor their children are dropped from the tree.
 *
 * Args:
 *   folders: Flat folder list as the server reports it.
 *
 * Returns:
 *   Top-level folder nodes with their children nested and ordered by the
 *   shared folder order.
 */
export function buildFolderTree(folders: Folder[]): FolderNode[] {
  const nodes = new Map<string, FolderNode>();
  for (const folder of folders) {
    nodes.set(folder.id, { ...folder, children: [] });
  }

  const parentById = new Map<string, string | undefined>();
  for (const folder of folders) {
    const parentId =
      folder.parentId && nodes.has(folder.parentId) && folder.parentId !== folder.id
        ? folder.parentId
        : undefined;
    parentById.set(folder.id, parentId);
  }

  const roots: FolderNode[] = [];
  for (const folder of folders) {
    const node = nodes.get(folder.id)!;
    const parentId = isFolderInCycle(folder.id, parentById)
      ? undefined
      : parentById.get(folder.id);
    const parent = parentId ? nodes.get(parentId) : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  sortSiblings(roots);
  return roots;
}
