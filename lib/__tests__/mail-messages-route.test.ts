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
