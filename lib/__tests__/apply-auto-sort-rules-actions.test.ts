/**
 * Rule matching and rule actions: the wildcard matcher must stay linear on
 * hostile patterns, and the message operations must cover every action the
 * editor offers.
 */

import { describe, expect, it, vi } from 'vitest';
import { applyRuleActions, checkMessageMatchesRule } from '@/lib/apply-auto-sort-rules';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';
import type { AutoSortRule, MessageListItem } from '@/lib/types';

/**
 * Builds a message list item with the given subject.
 *
 * Args:
 *   subject: Subject line the conditions are tested against.
 *
 * Returns:
 *   The message handed to the matcher.
 */
function message(subject: string): MessageListItem {
  return {
    id: 'msg-1',
    from: { email: 'sender@example.test', name: 'Sender' },
    to: [{ email: 'me@example.test' }],
    subject,
    snippet: '',
    date: new Date('2026-01-01T00:00:00.000Z'),
    flags: { unread: false, starred: false, important: false, hasAttachments: false },
    size: 1024,
  };
}

/**
 * Builds an enabled rule with one condition and no actions.
 *
 * Args:
 *   condition: Condition the matcher evaluates.
 *
 * Returns:
 *   The rule handed to the matcher.
 */
function matchingRule(condition: AutoSortRule['conditions']['conditions'][number]): AutoSortRule {
  return {
    id: 'rule-1',
    name: 'Rule',
    enabled: true,
    conditions: { logic: 'AND', conditions: [condition] },
    actions: [],
    priority: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

/**
 * Builds a rule whose actions are applied to a message.
 *
 * Args:
 *   actions: Actions of the rule.
 *
 * Returns:
 *   The rule handed to `applyRuleActions`.
 */
function actionRule(actions: AutoSortRule['actions']): AutoSortRule {
  return {
    id: 'rule-1',
    name: 'Rule',
    enabled: true,
    conditions: { logic: 'AND', conditions: [] },
    actions,
    priority: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe('checkMessageMatchesRule wildcard matching', () => {
  const provider = {} as never;

  it('matches case-insensitively across the whole subject', async () => {
    const rule = matchingRule({ field: 'subject', operator: 'matches', value: 'invoice-*-2026?' });

    await expect(checkMessageMatchesRule(message('Invoice-0042-2026a'), rule, provider, 'acc', 'inbox')).resolves.toBe(true);
    await expect(checkMessageMatchesRule(message('Invoice-0042-2025a'), rule, provider, 'acc', 'inbox')).resolves.toBe(false);
  });

  it('treats an asterisk in the text as text, not as the pattern star', async () => {
    const suffixRule = matchingRule({ field: 'subject', operator: 'matches', value: '*a' });
    await expect(checkMessageMatchesRule(message('*ba'), suffixRule, provider, 'acc', 'inbox')).resolves.toBe(true);
    await expect(checkMessageMatchesRule(message('ba'), suffixRule, provider, 'acc', 'inbox')).resolves.toBe(true);

    const starOnlyRule = matchingRule({ field: 'subject', operator: 'matches', value: '*' });
    await expect(checkMessageMatchesRule(message('*more'), starOnlyRule, provider, 'acc', 'inbox')).resolves.toBe(true);
  });

  it('treats regex metacharacters as literal text', async () => {
    const rule = matchingRule({ field: 'subject', operator: 'matches', value: 'a.b(c)' });

    await expect(checkMessageMatchesRule(message('a.b(c)'), rule, provider, 'acc', 'inbox')).resolves.toBe(true);
    await expect(checkMessageMatchesRule(message('axb(c)'), rule, provider, 'acc', 'inbox')).resolves.toBe(false);
  });

  it('stays fast on a pattern built from repeated stars', async () => {
    const rule = matchingRule({
      field: 'subject',
      operator: 'matches',
      value: `${'*a'.repeat(60)}*b`,
    });
    const hostile = 'a'.repeat(5000);

    const startedAt = performance.now();
    const matched = await checkMessageMatchesRule(message(hostile), rule, provider, 'acc', 'inbox');
    const elapsed = performance.now() - startedAt;

    expect(matched).toBe(false);
    expect(elapsed).toBeLessThan(1000);
  });
});

describe('checkMessageMatchesRule details and size', () => {
  const provider = {} as never;

  it('matches cc and bcc recipients of a message detail', async () => {
    const detail = {
      ...message(''),
      cc: [{ email: 'copy@example.test', name: 'Copy' }],
      bcc: [{ email: 'blind@example.test', name: 'Blind' }],
      body: { text: 'hello' },
    };

    await expect(
      checkMessageMatchesRule(
        detail,
        matchingRule({ field: 'cc', operator: 'contains', value: 'copy@example.test' }),
        provider,
        'acc',
        'inbox'
      )
    ).resolves.toBe(true);
    await expect(
      checkMessageMatchesRule(
        detail,
        matchingRule({ field: 'bcc', operator: 'contains', value: 'blind@example.test' }),
        provider,
        'acc',
        'inbox'
      )
    ).resolves.toBe(true);
    await expect(
      checkMessageMatchesRule(
        detail,
        matchingRule({ field: 'cc', operator: 'contains', value: 'missing@example.test' }),
        provider,
        'acc',
        'inbox'
      )
    ).resolves.toBe(false);
  });

  it('loads the full message when a list item has to be checked for cc', async () => {
    vi.useFakeTimers();
    const getMessage = vi.fn().mockResolvedValue({
      ...message(''),
      cc: [{ email: 'copy@example.test' }],
      body: { text: 'hello' },
    });

    const pending = checkMessageMatchesRule(
      message(''),
      matchingRule({ field: 'cc', operator: 'contains', value: 'copy@example.test' }),
      { getMessage } as never,
      'acc',
      'inbox'
    );
    await vi.advanceTimersByTimeAsync(200);

    await expect(pending).resolves.toBe(true);
    expect(getMessage).toHaveBeenCalledWith('acc', 'msg-1');
    vi.useRealTimers();
  });

  it('matches cc together with size from loaded details', async () => {
    vi.useFakeTimers();
    const listItem = message('');
    const fullDetail = {
      ...message(''),
      cc: [{ email: 'copy@example.test' }],
      body: { text: 'hello' },
      attachments: [],
      size: 2048,
    };
    const getMessage = vi.fn().mockResolvedValue(fullDetail);
    const rule: AutoSortRule = {
      ...actionRule([]),
      conditions: {
        logic: 'AND',
        conditions: [
          { field: 'cc', operator: 'contains', value: 'copy@example.test' },
          { field: 'size', operator: 'equals', value: 2048 },
        ],
      },
    };

    const pending = checkMessageMatchesRule(
      listItem,
      rule,
      { getMessage } as never,
      'acc',
      'inbox'
    );
    await vi.advanceTimersByTimeAsync(200);

    await expect(pending).resolves.toBe(true);
    vi.useRealTimers();
  });

  it('keeps the list item size when loaded details omit it', async () => {
    vi.useFakeTimers();
    const listItem = message('');
    const fullDetail = {
      ...message(''),
      cc: [{ email: 'copy@example.test' }],
      body: { text: 'hello' },
      attachments: [],
    };
    delete (fullDetail as { size?: number }).size;
    const getMessage = vi.fn().mockResolvedValue(fullDetail);
    const rule: AutoSortRule = {
      ...actionRule([]),
      conditions: {
        logic: 'AND',
        conditions: [
          { field: 'cc', operator: 'contains', value: 'copy@example.test' },
          { field: 'size', operator: 'equals', value: 1024 },
        ],
      },
    };

    const pending = checkMessageMatchesRule(
      listItem,
      rule,
      { getMessage } as never,
      'acc',
      'inbox'
    );
    await vi.advanceTimersByTimeAsync(200);

    await expect(pending).resolves.toBe(true);
    vi.useRealTimers();
  });

  it('compares size exactly when the operator is equals', async () => {
    const equalsRule = matchingRule({ field: 'size', operator: 'equals', value: 1024 });
    const otherSizeRule = matchingRule({ field: 'size', operator: 'equals', value: 1025 });

    await expect(
      checkMessageMatchesRule(message(''), equalsRule, provider, 'acc', 'inbox')
    ).resolves.toBe(true);
    await expect(
      checkMessageMatchesRule(message(''), otherSizeRule, provider, 'acc', 'inbox')
    ).resolves.toBe(false);
  });
});

describe('applyRuleActions', () => {
  it('marks a message as important with the important flag', async () => {
    const provider = {
      updateMessageFlags: vi.fn().mockResolvedValue(undefined),
    };

    await applyRuleActions(
      'msg-1',
      actionRule([{ type: 'markImportant' }]),
      provider as never,
      'acc'
    );

    expect(provider.updateMessageFlags).toHaveBeenCalledWith('acc', 'msg-1', { important: true });
  });

  it('deletes the message through the provider', async () => {
    const provider = {
      bulkUpdateMessages: vi.fn().mockResolvedValue(undefined),
      getFolders: vi.fn(),
    };

    await applyRuleActions('msg-1', actionRule([{ type: 'delete' }]), provider as never, 'acc');

    expect(provider.bulkUpdateMessages).toHaveBeenCalledWith('acc', {
      ids: ['msg-1'],
      action: 'delete',
    });
  });

  it('resolves a system folder role to the real folder id', async () => {
    const provider = {
      bulkUpdateMessages: vi.fn().mockResolvedValue(undefined),
      getFolders: vi.fn().mockResolvedValue([{ id: 'folder-spam', name: 'Spam', role: 'spam', unreadCount: 0 }]),
    };

    await applyRuleActions('msg-1', actionRule([{ type: 'move', folderId: 'spam' }]), provider as never, 'acc');

    expect(provider.bulkUpdateMessages).toHaveBeenCalledWith('acc', {
      ids: ['msg-1'],
      action: 'move',
      payload: { folderId: 'folder-spam' },
    });
  });

  it('does not look folders up for a concrete folder id', async () => {
    const provider = {
      bulkUpdateMessages: vi.fn().mockResolvedValue(undefined),
      getFolders: vi.fn().mockResolvedValue([]),
    };

    await applyRuleActions(
      'msg-1',
      actionRule([{ type: 'moveToFolder', folderId: 'folder-invoices' }]),
      provider as never,
      'acc'
    );

    expect(provider.getFolders).not.toHaveBeenCalled();
    expect(provider.bulkUpdateMessages).toHaveBeenCalledWith('acc', {
      ids: ['msg-1'],
      action: 'move',
      payload: { folderId: 'folder-invoices' },
    });
  });

  it('propagates a rejected OAuth grant instead of treating the action as applied', async () => {
    const error = new OAuthReauthorizationRequiredError();
    const provider = {
      bulkUpdateMessages: vi.fn().mockRejectedValue(error),
      getFolders: vi.fn(),
    };

    await expect(
      applyRuleActions('msg-1', actionRule([{ type: 'delete' }]), provider as never, 'acc')
    ).rejects.toBe(error);
  });

  it('propagates a rejected OAuth grant while loading a message body for a rule', async () => {
    const error = new OAuthReauthorizationRequiredError();
    const provider = {
      getMessage: vi.fn().mockRejectedValue(error),
    };
    const rule = matchingRule({ field: 'body', operator: 'contains', value: 'invoice' });

    await expect(
      checkMessageMatchesRule(message('Body'), rule, provider as never, 'acc', 'inbox')
    ).rejects.toBe(error);
  });

  it('skips a move to the current folder and passes the source folder when it changes', async () => {
    const provider = {
      bulkUpdateMessages: vi.fn().mockResolvedValue(undefined),
      getFolders: vi.fn().mockResolvedValue([]),
    };

    await applyRuleActions(
      'msg-1',
      actionRule([{ type: 'move', folderId: 'inbox-1' }]),
      provider as never,
      'acc',
      'inbox-1'
    );
    expect(provider.bulkUpdateMessages).not.toHaveBeenCalled();

    await applyRuleActions(
      'msg-1',
      actionRule([{ type: 'move', folderId: 'spam-1' }]),
      provider as never,
      'acc',
      'inbox-1'
    );
    expect(provider.bulkUpdateMessages).toHaveBeenCalledWith('acc', {
      ids: ['msg-1'],
      action: 'move',
      payload: { folderId: 'spam-1', sourceFolderId: 'inbox-1' },
    });
  });
});
