import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MailLayout from '@/app/[locale]/mail/layout';

const mocks = vi.hoisted(() => ({
  search: 'folder=inbox&view=flat',
  viewerProps: null as {
    message?: unknown;
    isSpam?: boolean;
    onNotSpam?: () => void;
    onSpam?: () => void;
  } | null,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({ locale: 'en', messageId: 'message-1' }),
  useSearchParams: () => new URLSearchParams(mocks.search),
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
vi.mock('@/components/message-viewer', () => ({
  MessageViewer: (props: {
    message?: unknown;
    isSpam?: boolean;
    onNotSpam?: () => void;
    onSpam?: () => void;
  }) => {
    mocks.viewerProps = props;
    return null;
  },
}));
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

const SETTINGS = {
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
};

const FOLDERS = [
  { id: 'inbox-1', name: 'Inbox', role: 'inbox', unreadCount: 0, totalCount: 0 },
  { id: 'spam-1', name: 'Spam', role: 'spam', unreadCount: 0, totalCount: 0 },
];

/**
 * Builds a message detail carrying the given folder membership.
 *
 * Args:
 *   folderIds: Mailboxes the message belongs to.
 *
 * Returns:
 *   The message detail payload.
 */
function messageDetail(folderIds: string[]) {
  return {
    id: 'message-1',
    threadId: 'thread-1',
    folderIds,
    from: { email: 'sender@example.test' },
    to: [{ email: 'me@example.test' }],
    subject: 'Message',
    date: '2026-12-17T10:00:00Z',
    body: { text: 'Body' },
    attachments: [],
    flags: { unread: false, starred: false, important: false, hasAttachments: false },
  };
}

/**
 * Renders the mail layout with the selected message detail fetched from fetch.
 *
 * Args:
 *   folderIds: Mailboxes the selected message belongs to.
 *
 * Returns:
 *   The fetch mock used by the layout.
 */
async function renderLayout(folderIds: string[]) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    const target = String(url);
    if (target.includes('/api/settings/hotkeys')) return jsonResponse([]);
    if (target.includes('/api/settings')) return jsonResponse(SETTINGS);
    if (target.includes('/api/mail/folders')) return jsonResponse(FOLDERS);
    if (target.includes('/api/mail/messages/message-1')) {
      return jsonResponse(messageDetail(folderIds));
    }
    if (target.includes('/api/mail/messages') && target.includes('/bulk')) {
      return jsonResponse({ success: true });
    }
    if (target.includes('/api/mail/messages')) {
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
  await waitFor(() => expect(mocks.viewerProps?.message).toBeTruthy());
  return fetchMock;
}

describe('Mail workspace message spam action', () => {
  beforeEach(() => {
    mocks.viewerProps = null;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    vi.stubGlobal('EventSource', FakeEventSource);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('treats a message whose mailboxes include the spam folder as spam and passes it as the source', async () => {
    mocks.search = 'folder=inbox&view=flat';
    const fetchMock = await renderLayout(['spam-1']);

    expect(mocks.viewerProps?.isSpam).toBe(true);

    await act(async () => {
      mocks.viewerProps?.onNotSpam?.();
    });

    await waitFor(() => {
      const bulkCall = fetchMock.mock.calls.find(
        ([url]) => String(url).includes('/api/mail/messages/bulk')
      );
      expect(bulkCall).toBeTruthy();
      expect(JSON.parse(String(bulkCall![1]?.body))).toEqual({
        ids: ['message-1'],
        action: 'notSpam',
        payload: { sourceFolderId: 'spam-1' },
      });
    });
  });

  it('does not treat a message outside the spam folder as spam when viewed from spam', async () => {
    mocks.search = 'folder=spam-1&view=flat';
    const fetchMock = await renderLayout(['inbox-1']);

    expect(mocks.viewerProps?.isSpam).toBe(false);

    await act(async () => {
      mocks.viewerProps?.onSpam?.();
    });

    await waitFor(() => {
      const bulkCall = fetchMock.mock.calls.find(
        ([url]) => String(url).includes('/api/mail/messages/bulk')
      );
      expect(bulkCall).toBeTruthy();
      expect(JSON.parse(String(bulkCall![1]?.body))).toEqual({
        ids: ['message-1'],
        action: 'spam',
        payload: { sourceFolderId: 'inbox-1' },
      });
    });
  });
});
