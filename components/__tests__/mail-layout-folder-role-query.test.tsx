import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MailLayout from '@/app/[locale]/mail/layout';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({ locale: 'en' }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: () => (key: string) => key,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('react-swipeable', () => ({
  useSwipeable: () => ({}),
}));

vi.mock('@/components/sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/message-list', () => ({ MessageList: () => null }));
vi.mock('@/components/message-viewer', () => ({ MessageViewer: () => null }));
vi.mock('@/components/conversation-reader', () => ({ ConversationReader: () => null }));
vi.mock('@/components/quick-filters', () => ({ QuickFilters: () => null }));
vi.mock('@/components/search-bar', () => ({ SearchBar: () => null }));
vi.mock('@/components/account-menu', () => ({ AccountMenu: () => null }));
vi.mock('@/components/compose', () => ({ Compose: () => null }));

class FakeEventSource {
  static CLOSED = 2;
  readyState = 1;
  addEventListener() {}
  close() {}
  onerror: (() => void) | null = null;
}

/**
 * Builds a fetch response the layout reads as JSON.
 *
 * Args:
 *   body: Payload to answer with.
 *
 * Returns:
 *   The response.
 */
function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
  } as unknown as Response;
}

/**
 * Builds a promise the test resolves when the folder list should arrive.
 *
 * Returns:
 *   The promise and its resolver.
 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * Reads the folderId of a messages request URL.
 *
 * Args:
 *   url: Request URL the layout fetched.
 *
 * Returns:
 *   The folderId query parameter, or null when absent.
 */
function folderIdOf(url: string): string | null {
  return new URL(url, 'http://localhost').searchParams.get('folderId');
}

describe('Mail workspace folder listing', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    vi.stubGlobal('EventSource', FakeEventSource);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('starts the messages request only after the folder list resolved the role', async () => {
    const foldersResponse = deferred<Response>();
    const messageFolderIds: Array<string | null> = [];
    const fetchMock = vi.fn(async (url: string) => {
      const target = String(url);
      if (target.includes('/api/settings/hotkeys')) return jsonResponse([]);
      if (target.includes('/api/settings')) {
        return jsonResponse({
          theme: 'light',
          signatures: [],
          ui: {
            density: 'comfortable',
            messagesPerPage: 50,
            sortBy: 'date',
            sortOrder: 'desc',
            groupBy: 'none',
          },
          notifications: {},
        });
      }
      if (target.includes('/api/mail/folders')) return foldersResponse.promise;
      if (target.includes('/api/mail/messages')) {
        messageFolderIds.push(folderIdOf(target));
        return jsonResponse({ messages: [], nextCursor: undefined });
      }
      if (target.includes('/api/mail/status')) {
        return jsonResponse({ smtp: 'up', imapJmap: 'up', updatedAt: '' });
      }
      if (target.includes('/api/auth/me')) {
        return jsonResponse({ id: 'account', email: 'me@example.com', displayName: 'Me' });
      }
      return jsonResponse([]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MailLayout>
          <div />
        </MailLayout>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/mail/folders'))).toBe(
        true
      );
    });
    expect(messageFolderIds).toEqual([]);

    foldersResponse.resolve(
      jsonResponse([
        {
          id: 'mailbox-inbox-1',
          name: 'Inbox',
          role: 'inbox',
          unreadCount: 0,
          totalCount: 0,
        },
      ])
    );

    await waitFor(() => {
      expect(messageFolderIds).toEqual(['mailbox-inbox-1']);
    });
  });
});
