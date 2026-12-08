import type { Folder } from '@/lib/types';

/**
 * Finds the archive folder among the folders of an account.
 *
 * The role wins over the name: a trash folder may be called "Archived Trash",
 * and archiving into it deletes mail. Only a folder without a system role is
 * recognised by its name.
 *
 * Args:
 *   folders: Folders as the provider reports them.
 *
 * Returns:
 *   The archive folder, or undefined when the account has none.
 */
export function findArchiveFolder(folders: Folder[]): Folder | undefined {
  return (
    folders.find((folder) => folder.role === 'archive') ??
    folders.find(
      (folder) => folder.role === 'custom' && folder.name.toLowerCase().includes('archive')
    )
  );
}
