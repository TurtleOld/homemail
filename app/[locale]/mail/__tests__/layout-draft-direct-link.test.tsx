import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useParams: () => ({ locale: 'en', messageId: 'msg-1' }),
  useSearchParams: () => new URLSearchParams('folder=drafts-1'),
}));

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

vi.mock('next/dynamic', () => ({
  default: () => (props: { open?: boolean }) => (
    <div data-testid="compose" data-open={String(Boolean(props.open))} />
  ),
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey }: { queryKey: unknown[] }) => {
    const key = queryKey[0];
    if (key === 'folders') {
      return {
        data: [
          { id: 'drafts-1', role: 'drafts', name: 'Drafts', unreadCount: 0, totalCount: 0 },
          { id: 'inbox-1', role: 'inbox', name: 'Inbox', unreadCount: 0, totalCount: 0 },
        ],
        refetch: vi.fn(),
      };
    }
    if (key === 'message') {
      return {
        data: {
          id: 'msg-1',
          from: { email: 'sender@example.test' },
          to: [{ email: 'recipient@example.test' }],
          subject: 'Already sent',
          date: new Date(),
          body: { text: 'Body' },
          attachments: [],
          flags: { unread: false, starred: false, important: false, hasAttachments: false },
          keywords: {},
          isDraft: false,
        },
        isLoading: false,
        error: null,
      };
    }
    if (key === 'mail-thread') return { data: null };
    return { data: undefined };
  },
  useInfiniteQuery: () => ({
    data: { pages: [{ messages: [] }] },
    fetchNextPage: vi.fn(),
    hasNextPage: false,
    isFetchingNextPage: false,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
    setQueriesData: vi.fn(),
    setQueryData: vi.fn(),
  }),
}));

vi.mock('@/components/sidebar', () => ({ Sidebar: () => <div data-testid="sidebar" /> }));
vi.mock('@/components/message-list', () => ({ MessageList: () => <div data-testid="message-list" /> }));
vi.mock('@/components/message-viewer', () => ({
  MessageViewer: ({ message }: { message?: { id: string } | null }) => (
    <div data-testid="message-viewer">{message?.id}</div>
  ),
}));
vi.mock('@/components/conversation-reader', () => ({ ConversationReader: () => null }));
vi.mock('@/components/quick-filters', () => ({ QuickFilters: () => null }));
vi.mock('@/components/search-bar', () => ({ SearchBar: () => null }));
vi.mock('@/components/account-menu', () => ({ AccountMenu: () => null }));
vi.mock('react-hotkeys-hook', () => ({ useHotkeys: vi.fn() }));
vi.mock('react-swipeable', () => ({ useSwipeable: () => ({}) }));

import MailLayout from '../layout';

class EventSourceMock {
  readyState = 0;
  addEventListener = vi.fn();
  close = vi.fn();
}

describe('MailLayout direct link to a sent message in Drafts', () => {
  beforeEach(() => {
    router.push.mockClear();
    vi.stubGlobal('EventSource', EventSourceMock);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/mail/messages/msg-1') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: 'msg-1',
              from: { email: 'sender@example.test' },
              to: [{ email: 'recipient@example.test' }],
              subject: 'Already sent',
              date: '2026-01-01T00:00:00.000Z',
              body: { text: 'Body' },
              attachments: [],
              flags: { unread: false, starred: false, important: false, hasAttachments: false },
              keywords: {},
              isDraft: false,
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the sent message in the viewer instead of opening the composer', async () => {
    render(<MailLayout><div /></MailLayout>);

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith('/api/mail/messages/msg-1');
    });

    expect(screen.getByTestId('message-viewer')).toHaveTextContent('msg-1');
    expect(screen.getByTestId('compose')).toHaveAttribute('data-open', 'false');
  });
});
