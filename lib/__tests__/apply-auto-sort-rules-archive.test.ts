/**
 * Auto-sort archiving behaviour.
 *
 * The `autoArchive` action must move a message only into the archive folder;
 * a trash folder — even one named like an archive — is never a substitute.
 */

import { describe, expect, it, vi } from 'vitest';
import { applyRuleActions } from '@/lib/apply-auto-sort-rules';
import type { AutoSortRule } from '@/lib/types';

/**
 * Builds a rule whose only action is archiving messages older than a week.
 *
 * Returns:
 *   The rule handed to `applyRuleActions`.
 */
function archiveRule(): AutoSortRule {
  return {
    id: 'rule-1',
    name: 'Archive old mail',
    enabled: true,
    conditions: { logic: 'AND', conditions: [] },
    actions: [{ type: 'autoArchive', payload: { days: 7 } }],
    priority: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

/**
 * Builds a provider mock serving one month old message and the given folders.
 *
 * Args:
 *   options: Folders the account reports.
 *
 * Returns:
 *   A provider mock recording the message operations.
 */
function provider(options: {
  folders: Array<{ id: string; name: string; role: string }>;
  messageDate?: Date;
}) {
  return {
    getMessage: vi.fn().mockResolvedValue({
      id: 'msg-1',
      subject: 'Old newsletter',
      date: (
        options.messageDate ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
      ).toISOString(),
    }),
    getFolders: vi.fn().mockResolvedValue(
      options.folders.map((folder) => ({ ...folder, unreadCount: 0 }))
    ),
    bulkUpdateMessages: vi.fn().mockResolvedValue(undefined),
  };
}

/** A trash folder whose name alone would pass for an archive folder. */
const TRASH = { id: 'trash-1', name: 'Archived Trash', role: 'trash' };
/** An archive folder whose name says nothing about archiving. */
const ARCHIVE = { id: 'archive-1', name: 'Архив', role: 'archive' };

describe('applyRuleActions autoArchive', () => {
  it('moves the message into the archive folder', async () => {
    const mailProvider = provider({ folders: [TRASH, ARCHIVE] });

    await applyRuleActions('msg-1', archiveRule(), mailProvider as never, 'account-1');

    expect(mailProvider.bulkUpdateMessages).toHaveBeenCalledWith('account-1', {
      ids: ['msg-1'],
      action: 'move',
      payload: { folderId: 'archive-1' },
    });
  });

  it('leaves the message alone when the account has no archive folder', async () => {
    const mailProvider = provider({ folders: [TRASH] });

    await applyRuleActions('msg-1', archiveRule(), mailProvider as never, 'account-1');

    expect(mailProvider.bulkUpdateMessages).not.toHaveBeenCalled();
  });

  it('skips archiving a message that already sits in the archive folder', async () => {
    const mailProvider = provider({ folders: [TRASH, ARCHIVE] });
    mailProvider.getMessage.mockResolvedValue({
      id: 'msg-1',
      subject: 'Old newsletter',
      folderIds: ['archive-1'],
      date: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    await applyRuleActions('msg-1', archiveRule(), mailProvider as never, 'account-1');

    expect(mailProvider.bulkUpdateMessages).not.toHaveBeenCalled();
  });

  it('passes the source folder of the archived message to the move', async () => {
    const mailProvider = provider({ folders: [TRASH, ARCHIVE] });
    mailProvider.getMessage.mockResolvedValue({
      id: 'msg-1',
      subject: 'Old newsletter',
      folderIds: ['inbox-1'],
      date: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    await applyRuleActions('msg-1', archiveRule(), mailProvider as never, 'account-1');

    expect(mailProvider.bulkUpdateMessages).toHaveBeenCalledWith('account-1', {
      ids: ['msg-1'],
      action: 'move',
      payload: { folderId: 'archive-1', sourceFolderId: 'inbox-1' },
    });
  });

  it('reports a deferred age action for a message younger than the threshold', async () => {
    const mailProvider = provider({ folders: [TRASH, ARCHIVE], messageDate: new Date() });

    const outcome = await applyRuleActions(
      'msg-1',
      archiveRule(),
      mailProvider as never,
      'account-1'
    );

    expect(outcome).toEqual({ deferred: true });
    expect(mailProvider.bulkUpdateMessages).not.toHaveBeenCalled();
  });

  it('reports a deferred age action for a young message with autoDelete', async () => {
    const mailProvider = provider({ folders: [TRASH, ARCHIVE], messageDate: new Date() });
    const rule: AutoSortRule = {
      ...archiveRule(),
      actions: [{ type: 'autoDelete', payload: { days: 7 } }],
    };

    const outcome = await applyRuleActions('msg-1', rule, mailProvider as never, 'account-1');

    expect(outcome).toEqual({ deferred: true });
    expect(mailProvider.bulkUpdateMessages).not.toHaveBeenCalled();
  });
});
