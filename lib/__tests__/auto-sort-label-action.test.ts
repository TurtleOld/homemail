import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AutoSortRule } from '@/lib/types';

describe('auto-sort label action and tag matching', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-auto-sort-label-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  function rule(overrides: Partial<AutoSortRule>): AutoSortRule {
    return {
      id: 'rule-1',
      name: 'Rule',
      enabled: true,
      conditions: { logic: 'AND', conditions: [] },
      actions: [],
      priority: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    };
  }

  it('applies the label action as a native JMAP keyword', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { applyRuleActions } = await import('@/lib/apply-auto-sort-rules');
    const label = await createLabel('account-1', { name: 'Work' });
    const updateMessageKeywords = vi.fn().mockResolvedValue(undefined);

    await applyRuleActions(
      'message-1',
      rule({ actions: [{ type: 'label', payload: { labelIds: [label.id] } }] }),
      { updateMessageKeywords } as never,
      'account-1',
    );

    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
  });

  it('clears a pending suppression when auto-sort assigns the same label', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { applyRuleActions } = await import('@/lib/apply-auto-sort-rules');
    const { readStorage, writeStorage } = await import('@/lib/storage');
    const label = await createLabel('account-1', { name: 'Work' });
    await writeStorage('labelKeywordsMigrated:account-1', {
      migratedIds: [],
      suppressedByMessageId: { 'message-1': [label.id] },
      pendingSuppressions: {
        'message-1': { labelIds: [label.id], startedAt: Date.now() },
      },
    });
    const updateMessageKeywords = vi.fn().mockResolvedValue(undefined);

    await applyRuleActions(
      'message-1',
      rule({ actions: [{ type: 'label', payload: { labelIds: [label.id] } }] }),
      { updateMessageKeywords } as never,
      'account-1',
    );

    expect(updateMessageKeywords).toHaveBeenCalledWith('account-1', 'message-1', {
      add: ['$label_work'],
    });
    const state = await readStorage<Record<string, unknown> | null>(
      'labelKeywordsMigrated:account-1',
      null,
    );
    expect(state).not.toHaveProperty('pendingSuppressions');
    expect(state).not.toHaveProperty('suppressedByMessageId');
  });

  it('matches a tags condition against the message native keyword', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { checkMessageMatchesRule } = await import('@/lib/apply-auto-sort-rules');
    await createLabel('account-1', { name: 'Работа' });

    const matched = await checkMessageMatchesRule(
      {
        id: 'message-1',
        from: { email: 'sender@example.test' },
        to: [{ email: 'me@example.test' }],
        subject: 'Subject',
        snippet: '',
        date: new Date('2026-12-17T00:00:00Z'),
        flags: { unread: false, starred: false, important: false, hasAttachments: false },
        size: 10,
        keywords: { $label_rabota: true },
      },
      rule({
        conditions: {
          logic: 'AND',
          conditions: [{ field: 'tags', operator: 'contains', value: 'Работа' }],
        },
      }),
      {} as never,
      'account-1',
      'inbox-1',
    );

    expect(matched).toBe(true);
  });

  it('matches any label for a contains condition holding several tags', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { checkMessageMatchesRule } = await import('@/lib/apply-auto-sort-rules');
    await createLabel('account-1', { name: 'Work' });
    await createLabel('account-1', { name: 'Urgent' });

    const matched = await checkMessageMatchesRule(
      {
        id: 'message-1',
        from: { email: 'sender@example.test' },
        to: [{ email: 'me@example.test' }],
        subject: 'Subject',
        snippet: '',
        date: new Date('2026-12-17T00:00:00Z'),
        flags: { unread: false, starred: false, important: false, hasAttachments: false },
        size: 10,
        keywords: { $label_work: true },
      },
      rule({
        conditions: {
          logic: 'AND',
          conditions: [
            { field: 'tags', operator: 'contains', value: ['Work', 'Urgent'] },
          ],
        },
      }),
      {} as never,
      'account-1',
      'inbox-1',
    );

    expect(matched).toBe(true);
  });

  it('matches every renamed label in a comma-separated tags condition', async () => {
    const { createLabel, updateLabel } = await import('@/lib/label-store');
    const { checkMessageMatchesRule } = await import('@/lib/apply-auto-sort-rules');
    const work = await createLabel('account-1', { name: 'Work' });
    await updateLabel('account-1', work.id, { name: 'Projects' });
    await createLabel('account-1', { name: 'Urgent' });

    const matched = await checkMessageMatchesRule(
      {
        id: 'message-1',
        from: { email: 'sender@example.test' },
        to: [{ email: 'me@example.test' }],
        subject: 'Subject',
        snippet: '',
        date: new Date('2026-12-17T00:00:00Z'),
        flags: { unread: false, starred: false, important: false, hasAttachments: false },
        size: 10,
        keywords: { $label_work: true },
      },
      rule({
        conditions: {
          logic: 'AND',
          conditions: [{ field: 'tags', operator: 'contains', value: 'Projects, Urgent' }],
        },
      }),
      {} as never,
      'account-1',
      'inbox-1',
    );

    expect(matched).toBe(true);
  });

  it('matches an exact label name containing a comma without splitting it', async () => {
    const { createLabel } = await import('@/lib/label-store');
    const { checkMessageMatchesRule } = await import('@/lib/apply-auto-sort-rules');
    await createLabel('account-1', { name: 'Acme, Inc.' });

    const matched = await checkMessageMatchesRule(
      {
        id: 'message-1',
        from: { email: 'sender@example.test' },
        to: [{ email: 'me@example.test' }],
        subject: 'Subject',
        snippet: '',
        date: new Date('2026-12-17T00:00:00Z'),
        flags: { unread: false, starred: false, important: false, hasAttachments: false },
        size: 10,
        keywords: { $label_acme_inc: true },
      },
      rule({
        conditions: {
          logic: 'AND',
          conditions: [{ field: 'tags', operator: 'contains', value: 'Acme, Inc.' }],
        },
      }),
      {} as never,
      'account-1',
      'inbox-1',
    );

    expect(matched).toBe(true);
  });

  it('never matches every message for an empty tags notIn condition', async () => {
    const { checkMessageMatchesRule } = await import('@/lib/apply-auto-sort-rules');

    const matched = await checkMessageMatchesRule(
      {
        id: 'message-1',
        from: { email: 'sender@example.test' },
        to: [{ email: 'me@example.test' }],
        subject: 'Subject',
        snippet: '',
        date: new Date('2026-12-17T00:00:00Z'),
        flags: { unread: false, starred: false, important: false, hasAttachments: false },
        size: 10,
        keywords: { $label_work: true },
      },
      rule({
        conditions: {
          logic: 'AND',
          conditions: [{ field: 'tags', operator: 'notIn', value: [] }],
        },
      }),
      {} as never,
      'account-1',
      'inbox-1',
    );

    expect(matched).toBe(false);
  });
});
