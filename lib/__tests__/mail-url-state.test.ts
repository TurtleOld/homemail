import { describe, expect, it } from 'vitest';
import {
  appendMessageSearchParams,
  buildMailListHref,
  buildMailMessageHref,
  parseMailListUrlState,
  serializeMailListUrlState,
} from '@/lib/mail-url-state';

describe('mail URL state', () => {
  it('parses validated list state and defaults to conversation view', () => {
    expect(parseMailListUrlState(new URLSearchParams('folder=inbox&q=family&filter=unread')))
      .toEqual({
        folderId: 'inbox',
        search: 'family',
        quickFilter: 'unread',
        presentation: 'conversation',
      });
  });

  it('drops unsupported filters and presentation values', () => {
    expect(parseMailListUrlState(new URLSearchParams('filter=unknown&view=split')))
      .toEqual({
        folderId: undefined,
        search: '',
        quickFilter: undefined,
        presentation: 'conversation',
      });
  });

  it('serializes only meaningful non-default state', () => {
    expect(serializeMailListUrlState({
      folderId: 'archive',
      search: '',
      presentation: 'flat',
    }).toString()).toBe('folder=archive&view=flat');
  });

  it('builds localized list and encoded reader links', () => {
    const state = { folderId: 'inbox', search: 'invoice', presentation: 'conversation' as const };
    expect(buildMailListHref('en', state)).toBe('/en/mail?folder=inbox&q=invoice');
    expect(buildMailMessageHref('ru', 'M/1+2', state))
      .toBe('/ru/mail/messages/M%2F1%2B2?folder=inbox&q=invoice');
  });
});

describe('appendMessageSearchParams', () => {
  it('combines a structured quick filter with the sidebar quick filter', () => {
    const params = new URLSearchParams();

    appendMessageSearchParams(params, 'is:unread', 'hasAttachments');

    expect(params.get('q')).toBeNull();
    expect(JSON.parse(params.get('messageFilter')!)).toEqual({
      filterGroup: {
        logic: 'AND',
        conditions: [
          { field: 'attachment', operator: 'equals', value: 'true' },
          { field: 'status', operator: 'equals', value: 'unread' },
        ],
      },
    });
  });

  it('sends a structured query only as a message filter', () => {
    const params = new URLSearchParams();

    appendMessageSearchParams(params, 'body:"invoice"');

    expect(params.get('q')).toBeNull();
    expect(JSON.parse(params.get('messageFilter')!)).toEqual({
      filterGroup: {
        logic: 'AND',
        conditions: [
          { field: 'body', operator: 'equals', value: 'invoice', caseSensitive: false },
        ],
      },
    });
  });

  it('combines the sidebar and structured quick filters regardless of which value is the sidebar one', () => {
    const sidebarAttachments = new URLSearchParams();
    appendMessageSearchParams(sidebarAttachments, 'is:unread', 'hasAttachments');
    const sidebarUnread = new URLSearchParams();
    appendMessageSearchParams(sidebarUnread, 'has:attachment', 'unread');

    const parsedAttachments = JSON.parse(sidebarAttachments.get('messageFilter')!);
    const parsedUnread = JSON.parse(sidebarUnread.get('messageFilter')!);
    expect(parsedAttachments.filterGroup.conditions).toEqual([
      { field: 'attachment', operator: 'equals', value: 'true' },
      { field: 'status', operator: 'equals', value: 'unread' },
    ]);
    expect(parsedUnread.filterGroup.conditions).toEqual([
      { field: 'status', operator: 'equals', value: 'unread' },
      { field: 'attachment', operator: 'equals', value: 'true' },
    ]);
  });

  it('keeps plain text as q next to the sidebar quick filter', () => {
    const params = new URLSearchParams();

    appendMessageSearchParams(params, 'invoice', 'hasAttachments');

    expect(params.get('q')).toBe('invoice');
    expect(JSON.parse(params.get('messageFilter')!)).toEqual({
      quickFilter: 'hasAttachments',
    });
  });
});
