/**
 * How the search box combines with the quick filter of the sidebar.
 *
 * The sidebar slot holds one quick filter, so a predicate typed into the query
 * used to replace the filter the user had picked. Both describe what the list
 * shows and neither may be lost.
 */

import { describe, expect, it } from 'vitest';
import { FilterQueryParser, resolveQuerySearch } from '@/lib/filter-parser';
import { convertFilterToJMAP } from '@/lib/filter-to-jmap';

/**
 * Reads the filter a resolved search asks the provider for.
 *
 * Args:
 *   search: Result of resolveQuerySearch.
 *
 * Returns:
 *   The JMAP filter the mailbox is listed with.
 */
function jmapOf(search: ReturnType<typeof resolveQuerySearch>) {
  return convertFilterToJMAP(
    search.messageFilter?.filterGroup,
    search.messageFilter?.quickFilter,
    undefined,
    'inbox-id'
  );
}

describe('search box over the active sidebar quick filter', () => {
  it('keeps the sidebar filter and the typed predicate together', () => {
    const search = resolveQuerySearch('is:unread', { quickFilter: 'hasAttachments' });

    expect(search.q).toBeUndefined();
    expect(jmapOf(search)).toEqual({
      notKeyword: '$seen',
      hasAttachment: true,
      inMailbox: 'inbox-id',
    });
  });

  it('keeps the group of the request next to both predicates', () => {
    const search = resolveQuerySearch('is:unread', {
      quickFilter: 'hasAttachments',
      filterGroup: {
        logic: 'OR',
        conditions: [
          { field: 'from', operator: 'contains', value: 'alice@example.test' },
          { field: 'from', operator: 'contains', value: 'bob@example.test' },
        ],
      },
    });

    expect(search.messageFilter?.quickFilter).toBeUndefined();
    expect(search.messageFilter?.filterGroup).toEqual({
      logic: 'AND',
      conditions: [
        { field: 'attachment', operator: 'equals', value: 'true' },
        { field: 'status', operator: 'equals', value: 'unread' },
      ],
      groups: [
        {
          logic: 'OR',
          conditions: [
            { field: 'from', operator: 'contains', value: 'alice@example.test' },
            { field: 'from', operator: 'contains', value: 'bob@example.test' },
          ],
        },
      ],
    });
  });

  it('does not duplicate a predicate the sidebar already applies', () => {
    const search = resolveQuerySearch('is:unread', { quickFilter: 'unread' });

    expect(search.messageFilter?.quickFilter).toBe('unread');
    expect(search.messageFilter?.filterGroup).toBeUndefined();
    expect(jmapOf(search)).toEqual({ notKeyword: '$seen', inMailbox: 'inbox-id' });
  });

  it('takes the quick filter of the query when the sidebar has none', () => {
    const search = resolveQuerySearch('is:unread', {});

    expect(search.messageFilter?.quickFilter).toBe('unread');
    expect(jmapOf(search)).toEqual({ notKeyword: '$seen', inMailbox: 'inbox-id' });
  });

  it('leaves plain words as the text to search', () => {
    const search = resolveQuerySearch('invoice', { quickFilter: 'hasAttachments' });

    expect(search).toEqual({ q: 'invoice', messageFilter: { quickFilter: 'hasAttachments' } });
  });

  it('combines the two request groups without leaving the query as raw text', () => {
    const messageFilter = {
      filterGroup: {
        logic: 'AND' as const,
        conditions: [{ field: 'subject' as const, operator: 'contains' as const, value: 'order' }],
      },
      quickFilter: 'hasAttachments' as const,
    };

    const search = resolveQuerySearch('from:alice@example.test', messageFilter);

    expect(search.q).toBeUndefined();
    expect(search.messageFilter).toEqual({
      quickFilter: 'hasAttachments',
      filterGroup: {
        logic: 'AND',
        conditions: [],
        groups: [
          messageFilter.filterGroup,
          {
            logic: 'AND',
            conditions: [
              {
                field: 'from',
                operator: 'contains',
                value: 'alice@example.test',
                caseSensitive: false,
              },
            ],
          },
        ],
      },
    });
  });

  it('does not duplicate a group the request already carries from the same query', () => {
    const parsed = FilterQueryParser.parse('from:alice@example.test');
    const messageFilter = {
      filterGroup: parsed.filterGroup,
      quickFilter: parsed.quickFilter,
    };

    const search = resolveQuerySearch('from:alice@example.test', messageFilter);

    expect(search.q).toBeUndefined();
    expect(search.messageFilter).toEqual(messageFilter);
  });
});
