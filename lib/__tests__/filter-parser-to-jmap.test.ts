import { describe, expect, it } from 'vitest';
import { FilterQueryParser } from '../filter-parser';
import { convertFilterToJMAP } from '../filter-to-jmap';

describe('search box to JMAP filter', () => {
  it('keeps a quick filter inside the OR branch it was typed in', () => {
    const parsed = FilterQueryParser.parse('from:alice@example.test OR is:unread');

    expect(parsed.quickFilter).toBeUndefined();
    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter, undefined, 'inbox-id')).toEqual({
      operator: 'OR',
      conditions: [
        { from: 'alice@example.test', inMailbox: 'inbox-id' },
        { notKeyword: '$seen', inMailbox: 'inbox-id' },
      ],
    });
  });

  it('lifts a quick filter out of a plain conjunction', () => {
    const parsed = FilterQueryParser.parse('from:alice@example.test is:unread');

    expect(parsed.quickFilter).toBe('unread');
    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter, undefined, 'inbox-id')).toEqual({
      from: 'alice@example.test',
      notKeyword: '$seen',
      inMailbox: 'inbox-id',
    });
  });

  it('keeps an attachment predicate and a sender in separate AND branches', () => {
    const parsed = FilterQueryParser.parse('has:attachment OR from:bob@example.test');

    expect(parsed.quickFilter).toBeUndefined();
    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter, undefined, 'inbox-id')).toEqual({
      operator: 'OR',
      conditions: [
        { hasAttachment: true, inMailbox: 'inbox-id' },
        { from: 'bob@example.test', inMailbox: 'inbox-id' },
      ],
    });
  });

  it('reads the folder of one OR branch without unscoping the other', () => {
    const parsed = FilterQueryParser.parse('folder:archive-id OR from:bob@example.test');

    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter, undefined, 'inbox-id')).toEqual({
      operator: 'OR',
      conditions: [
        { inMailbox: 'archive-id' },
        { from: 'bob@example.test', inMailbox: 'inbox-id' },
      ],
    });
  });

  it('does not parse plain words as structured search', () => {
    expect(FilterQueryParser.isStructured('invoice from amazon')).toBe(false);
    expect(FilterQueryParser.isStructured('from:amazon@example.test')).toBe(true);
    expect(FilterQueryParser.isStructured('is:unread')).toBe(true);
    expect(FilterQueryParser.isStructured('subject:"order" OR from:amazon@example.test')).toBe(true);
  });

  it('keeps every quick predicate of a conjunction', () => {
    const parsed = FilterQueryParser.parse('is:unread has:attachment');

    expect(parsed.quickFilter).toBeUndefined();
    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter, undefined, 'inbox-id')).toEqual({
      notKeyword: '$seen',
      hasAttachment: true,
      inMailbox: 'inbox-id',
    });
  });

  it('reads a quoted predicate as the text it quotes', () => {
    const parsed = FilterQueryParser.parse('subject:"is:read"');

    expect(parsed.quickFilter).toBeUndefined();
    expect(parsed.filterGroup?.conditions).toEqual([
      { field: 'subject', operator: 'equals', value: 'is:read', caseSensitive: false },
    ]);
  });

  it('lifts a lone quick predicate out of a plain conjunction', () => {
    const parsed = FilterQueryParser.parse('is:unread invoice');

    expect(parsed.quickFilter).toBe('unread');
    expect(parsed.filterGroup?.conditions).toEqual([
      expect.objectContaining({ field: 'body', value: 'invoice' }),
    ]);
  });
});
