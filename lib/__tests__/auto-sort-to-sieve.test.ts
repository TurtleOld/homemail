/**
 * Sieve generation must not let rule data break out of the statements it is
 * written into, and must skip rules the server would reject.
 */

import { describe, expect, it } from 'vitest';
import { convertRulesToSieve } from '@/lib/auto-sort-to-sieve';
import type { AutoSortRule, FilterCondition } from '@/lib/types';

/**
 * Builds an enabled rule with one condition and one action.
 *
 * Args:
 *   name: Rule name as entered by the user.
 *   condition: Single condition of the rule.
 *   actions: Actions to convert.
 *
 * Returns:
 *   The rule handed to `convertRulesToSieve`.
 */
function rule(
  name: string,
  condition: FilterCondition,
  actions: AutoSortRule['actions'] = [{ type: 'markRead' }]
): AutoSortRule {
  return {
    id: 'rule-1',
    name,
    enabled: true,
    conditions: { logic: 'AND', conditions: [condition] },
    actions,
    priority: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

const SUBJECT_CONTAINS: FilterCondition = { field: 'subject', operator: 'contains', value: 'newsletter' };

describe('convertRulesToSieve rule name', () => {
  it('flattens line breaks so a name cannot inject Sieve statements', () => {
    const script = convertRulesToSieve(
      [rule('Spam\nstop; redirect "attacker@example.test";\r\nkeep;', SUBJECT_CONTAINS)],
      () => undefined
    );

    expect(script).not.toContain('\r');
    expect(script.split('\n').filter((line) => line.startsWith('# Rule:'))).toHaveLength(1);
    expect(script.split('\n').some((line) => line.startsWith('redirect'))).toBe(false);
    expect(script).toContain('# Rule: Spam stop; redirect "attacker@example.test"; keep;');
  });
});

describe('convertRulesToSieve size conditions', () => {
  it('drops a negative size instead of emitting an invalid test', () => {
    const script = convertRulesToSieve(
      [rule('Negative size', { field: 'size', operator: 'gt', value: -5 })],
      () => undefined
    );

    expect(script).toBe('# No auto-sort rules could be converted to Sieve.\n');
  });

  it('drops a negative size written as a string', () => {
    const script = convertRulesToSieve(
      [rule('Negative size', { field: 'size', operator: 'lt', value: '-1024' })],
      () => undefined
    );

    expect(script).not.toContain('size :under');
  });

  it('keeps a non-negative size', () => {
    const script = convertRulesToSieve(
      [rule('Big mail', { field: 'size', operator: 'gt', value: 1048576 })],
      () => undefined
    );

    expect(script).toContain('size :over 1048576');
  });
});

describe('convertRulesToSieve actions', () => {
  it('marks important mail with the important keyword', () => {
    const script = convertRulesToSieve(
      [rule('Important', SUBJECT_CONTAINS, [{ type: 'markImportant' }])],
      () => undefined
    );

    expect(script).toContain('addflag "$important";');
    expect(script).not.toContain('Flagged');
  });

  it('moves deleted mail to Trash when the folder is known', () => {
    const script = convertRulesToSieve(
      [rule('Delete', SUBJECT_CONTAINS, [{ type: 'delete' }])],
      () => undefined,
      'Trash'
    );

    expect(script).toContain('fileinto "Trash";');
    expect(script).toContain('require ["fileinto"];');
    expect(script).not.toContain('discard;');
  });

  it('skips delete instead of discarding when no Trash folder is known', () => {
    const script = convertRulesToSieve(
      [rule('Delete', SUBJECT_CONTAINS, [{ type: 'delete' }])],
      () => undefined
    );

    expect(script).toBe('# No auto-sort rules could be converted to Sieve.\n');
    expect(script).not.toContain('discard;');
  });

  it('replaces a move with Trash when the same rule deletes afterwards', () => {
    const script = convertRulesToSieve(
      [
        rule('Move then delete', SUBJECT_CONTAINS, [
          { type: 'moveToFolder', folderId: 'inbox-id' },
          { type: 'delete' },
        ]),
      ],
      (id) => (id === 'inbox-id' ? 'Inbox' : undefined),
      'Trash'
    );

    expect(script).toContain('fileinto "Trash";');
    expect(script).not.toContain('fileinto "Inbox";');
    expect(script.match(/fileinto "/g)).toHaveLength(1);
  });

  it('skips a move-and-delete rule when no Trash folder is known', () => {
    const script = convertRulesToSieve(
      [
        rule('Move then delete', SUBJECT_CONTAINS, [
          { type: 'moveToFolder', folderId: 'inbox-id' },
          { type: 'delete' },
        ]),
      ],
      (id) => (id === 'inbox-id' ? 'Inbox' : undefined)
    );

    expect(script).toBe('# No auto-sort rules could be converted to Sieve.\n');
  });
});
