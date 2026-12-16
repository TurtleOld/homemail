import { afterEach, describe, expect, it, vi } from 'vitest';
import { convertFilterToJMAP } from '../filter-to-jmap';
import type { FilterCondition, FilterGroup, FilterOperator } from '../types';

/**
 * Builds a sender condition.
 *
 * Args:
 *   value: Address the sender must contain.
 *
 * Returns:
 *   The condition.
 */
function fromCondition(value: string): FilterCondition {
  return { field: 'from', operator: 'contains', value, caseSensitive: false };
}

/**
 * Builds a recipient condition.
 *
 * Args:
 *   value: Address the recipient must contain.
 *
 * Returns:
 *   The condition.
 */
function toCondition(value: string): FilterCondition {
  return { field: 'to', operator: 'contains', value, caseSensitive: false };
}

/**
 * Builds a date condition.
 *
 * Args:
 *   operator: Comparison of the condition.
 *   value: Date the condition compares against.
 *
 * Returns:
 *   The condition.
 */
function dateCondition(operator: FilterOperator, value: string): FilterCondition {
  return { field: 'date', operator, value };
}

describe('convertFilterToJMAP quick filters', () => {
  it('uses JMAP keywords for read state', () => {
    expect(convertFilterToJMAP(undefined, 'unread', undefined, 'inbox-id')).toEqual({
      inMailbox: 'inbox-id',
      notKeyword: '$seen',
    });
    expect(convertFilterToJMAP(undefined, 'read', undefined, 'inbox-id')).toEqual({
      inMailbox: 'inbox-id',
      hasKeyword: '$seen',
    });
  });

  it('uses the matching JMAP keyword for starred and important mail', () => {
    expect(convertFilterToJMAP(undefined, 'starred')).toEqual({
      hasKeyword: '$flagged',
    });
    expect(convertFilterToJMAP(undefined, 'important')).toEqual({
      hasKeyword: '$important',
    });
  });

  it('keeps attachment filtering unchanged', () => {
    expect(convertFilterToJMAP(undefined, 'hasAttachments')).toEqual({
      hasAttachment: true,
    });
  });
});

describe('convertFilterToJMAP group logic', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps every distinct field of an AND group in one condition', () => {
    const group: FilterGroup = {
      logic: 'AND',
      conditions: [fromCondition('alice@example.test'), toCondition('team@example.test')],
    };

    expect(convertFilterToJMAP(group, undefined, undefined, 'inbox-id')).toEqual({
      inMailbox: 'inbox-id',
      from: 'alice@example.test',
      to: 'team@example.test',
    });
  });

  it('keeps both values of a repeated field in an AND group', () => {
    const group: FilterGroup = {
      logic: 'AND',
      conditions: [fromCondition('alice@example.test'), fromCondition('bob@example.test')],
    };

    expect(convertFilterToJMAP(group)).toEqual({
      operator: 'AND',
      conditions: [{ from: 'alice@example.test' }, { from: 'bob@example.test' }],
    });
  });

  it('builds an OR operator instead of overwriting repeated fields', () => {
    const group: FilterGroup = {
      logic: 'OR',
      conditions: [fromCondition('alice@example.test'), fromCondition('bob@example.test')],
    };

    expect(convertFilterToJMAP(group, undefined, undefined, 'inbox-id')).toEqual({
      operator: 'OR',
      conditions: [
        { from: 'alice@example.test', inMailbox: 'inbox-id' },
        { from: 'bob@example.test', inMailbox: 'inbox-id' },
      ],
    });
  });

  it('keeps every OR branch in the listed mailbox unless it names its own', () => {
    const group: FilterGroup = {
      logic: 'OR',
      conditions: [
        { field: 'folder', operator: 'equals', value: 'archive-id' },
        fromCondition('bob@example.test'),
      ],
    };

    expect(convertFilterToJMAP(group, undefined, undefined, 'inbox-id')).toEqual({
      operator: 'OR',
      conditions: [
        { inMailbox: 'archive-id' },
        { from: 'bob@example.test', inMailbox: 'inbox-id' },
      ],
    });
  });

  it('scopes a nested OR branch without touching its siblings', () => {
    const group: FilterGroup = {
      logic: 'AND',
      conditions: [{ field: 'subject', operator: 'contains', value: 'invoice', caseSensitive: false }],
      groups: [
        {
          logic: 'OR',
          conditions: [
            { field: 'folder', operator: 'equals', value: 'archive-id' },
            fromCondition('alice@example.test'),
          ],
        },
      ],
    };

    expect(convertFilterToJMAP(group, undefined, undefined, 'inbox-id')).toEqual({
      operator: 'AND',
      conditions: [
        { subject: 'invoice' },
        {
          operator: 'OR',
          conditions: [
            { inMailbox: 'archive-id' },
            { from: 'alice@example.test', inMailbox: 'inbox-id' },
          ],
        },
      ],
    });
  });

  it('keeps AND sub-groups combined by OR', () => {
    const group: FilterGroup = {
      logic: 'OR',
      conditions: [],
      groups: [
        { logic: 'AND', conditions: [fromCondition('alice@example.test'), toCondition('me@example.test')] },
        { logic: 'AND', conditions: [toCondition('list@example.test')] },
      ],
    };

    expect(convertFilterToJMAP(group)).toEqual({
      operator: 'OR',
      conditions: [
        { from: 'alice@example.test', to: 'me@example.test' },
        { to: 'list@example.test' },
      ],
    });
  });

  it('converts a status condition of a branch into its JMAP keyword', () => {
    const group: FilterGroup = {
      logic: 'OR',
      conditions: [
        { field: 'status', operator: 'equals', value: 'starred' },
        { field: 'status', operator: 'notIn', value: 'unread' },
      ],
    };

    expect(convertFilterToJMAP(group)).toEqual({
      operator: 'OR',
      conditions: [{ hasKeyword: '$flagged' }, { hasKeyword: '$seen' }],
    });
  });

  it('converts an attachment condition of a branch', () => {
    const group: FilterGroup = {
      logic: 'AND',
      conditions: [{ field: 'attachment', operator: 'equals', value: 'true' }],
    };

    expect(convertFilterToJMAP(group, undefined, undefined, 'inbox-id')).toEqual({
      hasAttachment: true,
      inMailbox: 'inbox-id',
    });
  });

  it('converts a search without logging it', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    convertFilterToJMAP(
      { logic: 'OR', conditions: [fromCondition('alice@example.test')] },
      'unread',
      { spf: 'pass' },
      'inbox-id'
    );

    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('convertFilterToJMAP security filter', () => {
  it('builds RFC 8621 header tuples inside an AND filter', () => {
    expect(
      convertFilterToJMAP(
        undefined,
        undefined,
        { spf: 'pass', dkim: 'pass', dmarc: 'pass', dangerousAttachments: true },
        'inbox-id'
      )
    ).toEqual({
      operator: 'AND',
      conditions: [
        { header: ['Authentication-Results', 'spf=pass'], inMailbox: 'inbox-id' },
        { header: ['Authentication-Results', 'dkim=pass'] },
        { header: ['Authentication-Results', 'dmarc=pass'] },
        { header: ['X-Dangerous-Attachment', 'true'] },
      ],
    });
  });

  it('keeps one security requirement as a single two-element header tuple', () => {
    expect(convertFilterToJMAP(undefined, undefined, { spf: 'fail' })).toEqual({
      header: ['Authentication-Results', 'spf=fail'],
    });
  });
});

describe('convertFilterToJMAP date bounds', () => {
  // Stalwart keeps whole-second timestamps and compares after/before strictly, so
  // each bound moves to the second that makes the strict comparison exact.
  const boundary = '2026-11-01T00:00:00Z';
  const fractional = '2026-11-01T00:00:00.250Z';

  /**
   * Converts one date condition into a JMAP filter.
   *
   * Args:
   *   operator: Comparison of the condition.
   *   value: Date the condition compares against.
   *
   * Returns:
   *   The converted filter.
   */
  function filterFor(operator: FilterOperator, value: string) {
    return convertFilterToJMAP({
      logic: 'AND',
      conditions: [dateCondition(operator, value)],
    });
  }

  it('includes a message at the instant of an inclusive lower bound', () => {
    expect(filterFor('gte', boundary)).toEqual({ after: '2026-10-31T23:59:59Z' });
  });

  it('excludes a message at the instant of a strict lower bound', () => {
    expect(filterFor('gt', boundary)).toEqual({ after: '2026-11-01T00:00:00Z' });
  });

  it('excludes a message at the instant of a strict upper bound', () => {
    expect(filterFor('lt', boundary)).toEqual({ before: '2026-11-01T00:00:00Z' });
  });

  it('includes a message at the instant of an inclusive upper bound', () => {
    expect(filterFor('lte', boundary)).toEqual({ before: '2026-11-01T00:00:01Z' });
  });

  it('rounds a fractional lower bound to the whole second it must include', () => {
    expect(filterFor('gte', fractional)).toEqual({ after: '2026-11-01T00:00:00Z' });
    expect(filterFor('gt', fractional)).toEqual({ after: '2026-11-01T00:00:00Z' });
  });

  it('rounds a fractional upper bound to the whole second it must exclude', () => {
    expect(filterFor('lt', fractional)).toEqual({ before: '2026-11-01T00:00:01Z' });
    expect(filterFor('lte', fractional)).toEqual({ before: '2026-11-01T00:00:01Z' });
  });
});
