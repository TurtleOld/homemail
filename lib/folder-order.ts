import type { Folder } from '@/lib/types';

const SYSTEM_FOLDER_ORDER: Record<string, number> = {
  inbox: 1,
  drafts: 2,
  sent: 3,
  archive: 4,
  spam: 5,
  trash: 6,
};

const CUSTOM_FOLDER_ORDER = 100;

/**
 * Compares two folders for display in the sidebar and settings.
 *
 * System roles keep a fixed order, then the server sortOrder orders siblings
 * of the same role, and the name breaks remaining ties.
 *
 * Args:
 *   left: First folder.
 *   right: Second folder.
 *
 * Returns:
 *   Negative when left comes first, positive when right comes first.
 */
export function compareFolders(
  left: Pick<Folder, 'role' | 'name' | 'sortOrder'>,
  right: Pick<Folder, 'role' | 'name' | 'sortOrder'>
): number {
  const orderLeft = SYSTEM_FOLDER_ORDER[left.role] ?? CUSTOM_FOLDER_ORDER;
  const orderRight = SYSTEM_FOLDER_ORDER[right.role] ?? CUSTOM_FOLDER_ORDER;
  if (orderLeft !== orderRight) {
    return orderLeft - orderRight;
  }
  const sortLeft = left.sortOrder ?? 0;
  const sortRight = right.sortOrder ?? 0;
  if (sortLeft !== sortRight) {
    return sortLeft - sortRight;
  }
  return left.name.localeCompare(right.name);
}
