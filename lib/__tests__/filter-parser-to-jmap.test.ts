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

  it('maps a body predicate to the JMAP body filter', () => {
    const parsed = FilterQueryParser.parse('body:invoice');

    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter, undefined, 'inbox-id')).toEqual({
      body: 'invoice',
      inMailbox: 'inbox-id',
    });
  });

  it('parses size comparisons with units into a JMAP minSize', () => {
    const parsed = FilterQueryParser.parse('size:>1MB');

    expect(parsed.filterGroup?.conditions).toEqual([
      expect.objectContaining({ field: 'size', operator: 'gt', value: 1024 * 1024 }),
    ]);
    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter)).toEqual({
      minSize: 1024 * 1024 + 1,
    });
  });

  it('maps a negated text predicate to a NOT branch', () => {
    const parsed = FilterQueryParser.parse('-from:spam@example.test');

    expect(FilterQueryParser.isStructured('-from:spam@example.test')).toBe(true);
    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter, undefined, 'inbox-id')).toEqual({
      operator: 'AND',
      conditions: [
        { inMailbox: 'inbox-id' },
        { operator: 'NOT', conditions: [{ from: 'spam@example.test' }] },
      ],
    });
  });

  it('maps a negated folder predicate to inMailboxOtherThan without dropping the current folder', () => {
    const parsed = FilterQueryParser.parse('-folder:spam');

    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter, undefined, 'inbox-id')).toEqual({
      inMailbox: 'inbox-id',
      inMailboxOtherThan: ['spam'],
    });
  });

  it('resolves folder roles and names in folder predicates to mailbox ids', () => {
    const parsed = FilterQueryParser.parse('-folder:spam');
    const resolveFolder = (value: string) => (value === 'spam' ? 'spam-id' : value);

    expect(
      convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter, undefined, 'inbox-id', resolveFolder)
    ).toEqual({
      inMailbox: 'inbox-id',
      inMailboxOtherThan: ['spam-id'],
    });
  });
});
