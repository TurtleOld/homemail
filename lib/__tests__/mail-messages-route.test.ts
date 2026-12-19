import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getProvider: vi.fn(),
  getMessages: vi.fn(),
  readStorage: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({ getMailProviderForAccount: mocks.getProvider }));
vi.mock('@/lib/storage', () => ({ readStorage: mocks.readStorage }));

import { GET } from '@/app/api/mail/messages/route';

/**
 * Builds a listing request.
 *
 * Args:
 *   query: Query string of the request.
 *
 * Returns:
 *   The request the mail workspace sends.
 */
function list(query = 'folderId=inbox-1') {
  return new NextRequest(`https://app.example.test/api/mail/messages?${query}`);
}

describe('/api/mail/messages listing', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.getProvider.mockReturnValue({ getMessages: mocks.getMessages });
    mocks.getMessages.mockResolvedValue({ messages: [{ id: 'message-1' }] });
    mocks.readStorage.mockResolvedValue({});
  });

  it('serves a listing without logging it as an error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(list());

    expect(response.status).toBe(200);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('passes plain words through as a text search', async () => {
    await GET(list('folderId=inbox-1&q=invoice'));

    expect(mocks.getMessages).toHaveBeenCalledWith(
      'account-1',
      'inbox-1',
      expect.objectContaining({ q: 'invoice', messageFilter: undefined })
    );
  });

  it('rejects an invalid messageFilter with 400', async () => {
    const invalid = encodeURIComponent(
      JSON.stringify({ filterGroup: { logic: 'XOR', conditions: [] } })
    );

    const response = await GET(list(`folderId=inbox-1&messageFilter=${invalid}`));

    expect(response.status).toBe(400);
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('rejects a messageFilter that is not valid JSON', async () => {
    const response = await GET(
      list(`folderId=inbox-1&messageFilter=${encodeURIComponent('{not json')}`)
    );

    expect(response.status).toBe(400);
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('rejects an empty messageFilter parameter', async () => {
    const response = await GET(list('folderId=inbox-1&messageFilter='));

    expect(response.status).toBe(400);
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('rejects a messageFilter with an unparseable date', async () => {
    const invalid = encodeURIComponent(
      JSON.stringify({
        filterGroup: {
          logic: 'AND',
          conditions: [{ field: 'date', operator: 'gte', value: 'not-a-date' }],
        },
      })
    );

    const response = await GET(list(`folderId=inbox-1&messageFilter=${invalid}`));

    expect(response.status).toBe(400);
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('rejects a messageFilter with a calendar-invalid date', async () => {
    const invalid = encodeURIComponent(
      JSON.stringify({
        filterGroup: {
          logic: 'AND',
          conditions: [{ field: 'date', operator: 'gte', value: '2026-02-30' }],
        },
      })
    );

    const response = await GET(list(`folderId=inbox-1&messageFilter=${invalid}`));

    expect(response.status).toBe(400);
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('rejects a messageFilter with an out-of-range numeric date', async () => {
    const invalid = encodeURIComponent(
      JSON.stringify({
        filterGroup: {
          logic: 'AND',
          conditions: [{ field: 'date', operator: 'gte', value: 1e20 }],
        },
      })
    );

    const response = await GET(list(`folderId=inbox-1&messageFilter=${invalid}`));

    expect(response.status).toBe(400);
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it.each([
    ['lower Date boundary', { field: 'date', operator: 'gte', value: -8.64e15 }],
    ['upper Date boundary', { field: 'date', operator: 'lte', value: 8.64e15 }],
    ['ISO date at the upper Date boundary', { field: 'date', operator: 'lte', value: '+275760-09-13T00:00:00.000Z' }],
    ['date with a text operator', { field: 'date', operator: 'contains', value: '2026-11-01T00:00:00Z' }],
    ['size with a non-numeric value', { field: 'size', operator: 'gt', value: 'large' }],
    ['status with an unknown value', { field: 'status', operator: 'equals', value: 'archived' }],
    ['attachment with an unsupported operator', { field: 'attachment', operator: 'contains', value: 'true' }],
  ])('rejects a messageFilter with %s', async (_name, condition) => {
    const invalid = encodeURIComponent(
      JSON.stringify({ filterGroup: { logic: 'AND', conditions: [condition] } })
    );

    const response = await GET(list(`folderId=inbox-1&messageFilter=${invalid}`));

    expect(response.status).toBe(400);
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('accepts a messageFilter with a valid date condition', async () => {
    const valid = encodeURIComponent(
      JSON.stringify({
        filterGroup: {
          logic: 'AND',
          conditions: [{ field: 'date', operator: 'gte', value: '2026-11-01T00:00:00Z' }],
        },
      })
    );

    const response = await GET(list(`folderId=inbox-1&messageFilter=${valid}`));

    expect(response.status).toBe(200);
    expect(mocks.getMessages).toHaveBeenCalledWith(
      'account-1',
      'inbox-1',
      expect.objectContaining({
        messageFilter: {
          filterGroup: {
            logic: 'AND',
            conditions: [{ field: 'date', operator: 'gte', value: '2026-11-01T00:00:00Z' }],
          },
        },
      })
    );
  });

  it('rejects a messageFilter nested beyond the depth limit', async () => {
    let group: Record<string, unknown> = { logic: 'AND', conditions: [] };
    for (let depth = 0; depth < 8; depth += 1) {
      group = { logic: 'AND', conditions: [], groups: [group] };
    }
    const tooDeep = encodeURIComponent(JSON.stringify({ filterGroup: group }));

    const response = await GET(list(`folderId=inbox-1&messageFilter=${tooDeep}`));

    expect(response.status).toBe(400);
    expect(mocks.getMessages).not.toHaveBeenCalled();
  });

  it('parses a structured query into a filter instead of searching it as text', async () => {
    await GET(list('folderId=inbox-1&q=from%3Aalice%40example.test%20OR%20from%3Abob%40example.test'));

    expect(mocks.getMessages).toHaveBeenCalledWith(
      'account-1',
      'inbox-1',
      expect.objectContaining({
        q: undefined,
        messageFilter: {
          filterGroup: {
            logic: 'OR',
            conditions: [
              { field: 'from', operator: 'contains', value: 'alice@example.test', caseSensitive: false },
              { field: 'from', operator: 'contains', value: 'bob@example.test', caseSensitive: false },
            ],
          },
          quickFilter: undefined,
        },
      })
    );
  });
});
