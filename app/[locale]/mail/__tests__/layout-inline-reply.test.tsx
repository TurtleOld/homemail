/**
 * Reply and forward actions carry inline image attachments into the composer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
let routeMessageId = 'msg-1';
const queryClientMock = vi.hoisted(() => ({
  invalidateQueries: vi.fn(),
  setQueriesData: vi.fn(),
  setQueryData: vi.fn(),
}));
const composeProps = vi.hoisted(() => ({
  current: undefined as Record<string, any> | undefined,
}));

const sourceMessage = {
  id: 'msg-1',
  from: { email: 'sender@example.test', name: 'Sender' },
  to: [{ email: 'me@example.test' }, { email: 'other@example.test' }],
  cc: [{ email: 'copy@example.test' }],
  subject: 'Original subject',
  date: new Date('2026-01-01T00:00:00.000Z'),
  body: { html: '<p>Hello <img src="cid:logo@homemail"></p>' },
  attachments: [
    {
      id: 'blob-logo',
      filename: 'logo.png',
      mime: 'image/png',
      size: 3,
      contentId: 'logo@homemail',
      disposition: 'inline',
    },
  ],
  flags: { unread: false, starred: false, important: false, hasAttachments: true },
  replyTo: [],
  messageId: 'msg-1@example.test',
  inReplyTo: 'parent@example.test',
  references: ['root@example.test'],
  keywords: {},
};

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useParams: () => ({ locale: 'en', messageId: routeMessageId }),
  useSearchParams: () => new URLSearchParams('folder=inbox-1'),
}));

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { toast } from 'sonner';

vi.mock('next/dynamic', () => ({
  default: () => (props: Record<string, unknown>) => {
    composeProps.current = props;
    return <div data-testid="compose" />;
  },
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey }: { queryKey: unknown[] }) => {
    const key = queryKey[0];
    if (key === 'folders') {
      return {
        data: [
          { id: 'inbox-1', role: 'inbox', name: 'Inbox', unreadCount: 0, totalCount: 1 },
        ],
        refetch: vi.fn(),
      };
    }
    if (key === 'message') {
      return {
        data: sourceMessage,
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
  useQueryClient: () => queryClientMock,
}));

vi.mock('@/components/sidebar', () => ({ Sidebar: () => <div data-testid="sidebar" /> }));
vi.mock('@/components/message-list', () => ({ MessageList: () => <div data-testid="message-list" /> }));
vi.mock('@/components/message-viewer', () => ({
  MessageViewer: (props: {
    onForward?: () => void;
    onReply?: () => void;
    onReplyAll?: () => void;
  }) => (
    <div data-testid="message-viewer">
      <button type="button" onClick={() => void props.onForward?.()}>
        forward-action
      </button>
      <button type="button" onClick={() => void props.onReply?.()}>
        reply-action
      </button>
      <button type="button" onClick={() => void props.onReplyAll?.()}>
        reply-all-action
      </button>
    </div>
  ),
}));
vi.mock('@/components/conversation-reader', () => ({ ConversationReader: () => null }));
vi.mock('@/components/quick-filters', () => ({ QuickFilters: () => null }));
vi.mock('@/components/search-bar', () => ({ SearchBar: () => null }));
vi.mock('@/components/account-menu', () => ({ AccountMenu: () => null }));
vi.mock('react-hotkeys-hook', () => ({ useHotkeys: vi.fn() }));
vi.mock('react-swipeable', () => ({ useSwipeable: () => ({}) }));

import MailLayout from '../layout';

/**
 * Builds a fetch response carrying a JSON body.
 *
 * Args:
 *   body: Payload serialized as JSON.
 *
 * Returns:
 *   Response-like object consumed by the layout.
 */
function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

class EventSourceMock {
  readyState = 0;
  addEventListener = vi.fn();
  close = vi.fn();
}

/**
 * Renders the mail layout with the selected message loaded.
 */
function renderMailLayout() {
  render(
    <MailLayout>
      <div />
    </MailLayout>
  );
  return screen.findByTestId('message-viewer');
}

describe('MailLayout inline attachments on reply and forward', () => {
  beforeEach(() => {
    routeMessageId = 'msg-1';
    composeProps.current = undefined;
    sourceMessage.body = { html: '<p>Hello <img src="cid:logo@homemail"></p>' };
    sourceMessage.attachments = [
      {
        id: 'blob-logo',
        filename: 'logo.png',
        mime: 'image/png',
        size: 3,
        contentId: 'logo@homemail',
        disposition: 'inline',
      },
    ];
    vi.stubGlobal('EventSource', EventSourceMock);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url) === '/api/mail/messages/msg-1') {
          return jsonResponse(sourceMessage);
        }
        if (
          String(url) ===
          '/api/mail/attachments/blob-logo/download?messageId=msg-1'
        ) {
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
          } as unknown as Response;
        }
        return jsonResponse({});
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('passes inline attachments when forwarding a message', async () => {
    await renderMailLayout();

    fireEvent.click(screen.getByRole('button', { name: 'forward-action' }));

    await waitFor(() => {
      expect(composeProps.current?.forwardFrom?.attachments).toEqual([
        expect.objectContaining({
          filename: 'logo.png',
          mime: 'image/png',
          size: 3,
          data: 'AQID',
          disposition: 'inline',
          contentId: 'logo@homemail',
        }),
      ]);
    });
    expect(fetch).toHaveBeenCalledWith(
      '/api/mail/attachments/blob-logo/download?messageId=msg-1'
    );
  });

  it('passes inline attachments when replying to a message', async () => {
    await renderMailLayout();

    fireEvent.click(screen.getByRole('button', { name: 'reply-action' }));

    await waitFor(() => {
      expect(composeProps.current?.replyTo?.attachments).toEqual([
        expect.objectContaining({
          filename: 'logo.png',
          data: 'AQID',
          disposition: 'inline',
          contentId: 'logo@homemail',
        }),
      ]);
    });
    expect(composeProps.current?.replyTo?.inReplyTo).toBe('msg-1@example.test');
  });

  it('passes a visibly referenced cid attachment even when its disposition is attachment', async () => {
    sourceMessage.body = { html: '<p><img src="cid:logo@homemail"></p>' };
    sourceMessage.attachments = [
      {
        id: 'blob-logo',
        filename: 'logo.png',
        mime: 'image/png',
        size: 3,
        contentId: 'logo@homemail',
        disposition: 'attachment',
      },
    ];
    await renderMailLayout();

    fireEvent.click(screen.getByRole('button', { name: 'forward-action' }));

    await waitFor(() => {
      expect(composeProps.current?.forwardFrom?.attachments).toEqual([
        expect.objectContaining({
          filename: 'logo.png',
          data: 'AQID',
          disposition: 'inline',
          contentId: 'logo@homemail',
        }),
      ]);
    });
  });

  it('warns instead of silently dropping inline images that fail to download', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url) === '/api/mail/messages/msg-1') {
          return jsonResponse(sourceMessage);
        }
        if (String(url).includes('/api/mail/attachments/')) {
          return { ok: false, status: 500 } as unknown as Response;
        }
        return jsonResponse({});
      })
    );
    await renderMailLayout();

    fireEvent.click(screen.getByRole('button', { name: 'reply-action' }));

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith('inlineAttachmentsLoadError');
    });
    expect(composeProps.current?.replyTo?.attachments).toEqual([]);
  });

  it('discards a late attachment load after another compose action opened', async () => {
    let resolveFirstDownload: (value: Response) => void = () => {};
    let downloadCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url) === '/api/mail/messages/msg-1') {
          return jsonResponse(sourceMessage);
        }
        if (String(url).includes('/api/mail/attachments/')) {
          downloadCalls += 1;
          if (downloadCalls === 1) {
            return new Promise<Response>((resolve) => {
              resolveFirstDownload = resolve;
            });
          }
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => Uint8Array.from([4, 5, 6]).buffer,
          } as unknown as Response;
        }
        return jsonResponse({});
      })
    );
    await renderMailLayout();

    fireEvent.click(screen.getByRole('button', { name: 'reply-action' }));
    await waitFor(() => expect(downloadCalls).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: 'forward-action' }));

    await waitFor(() => {
      expect(composeProps.current?.forwardFrom?.attachments).toEqual([
        expect.objectContaining({ data: 'BAUG' }),
      ]);
    });

    await act(async () => {
      resolveFirstDownload({
        ok: true,
        status: 200,
        arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
      } as unknown as Response);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(composeProps.current?.forwardFrom?.attachments).toEqual([
      expect.objectContaining({ data: 'BAUG' }),
    ]);
    expect(composeProps.current?.replyTo).toBeUndefined();
  });

  it('discards a pending reply when browser history changes the selected message', async () => {
    let resolveDownload: (response: Response) => void = () => {};
    const download = new Promise<Response>((resolve) => {
      resolveDownload = resolve;
    });
    const fetchMock = vi.fn(async (url: string) =>
      url.startsWith('/api/mail/attachments/') ? download : jsonResponse({})
    );
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<MailLayout><div /></MailLayout>);
    fireEvent.click(await screen.findByRole('button', { name: 'reply-action' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/mail/attachments/blob-logo/download?messageId=msg-1'
      );
    });

    routeMessageId = 'msg-2';
    rerender(<MailLayout><div /></MailLayout>);
    await act(async () => {
      resolveDownload(new Response(Uint8Array.from([1, 2, 3])));
    });

    expect(composeProps.current?.replyTo).toBeUndefined();
  });

  it('passes inline attachments when replying to all recipients', async () => {
    await renderMailLayout();

    fireEvent.click(screen.getByRole('button', { name: 'reply-all-action' }));

    await waitFor(() => {
      expect(composeProps.current?.replyTo?.attachments).toEqual([
        expect.objectContaining({
          filename: 'logo.png',
          data: 'AQID',
          disposition: 'inline',
          contentId: 'logo@homemail',
        }),
      ]);
    });
    expect(composeProps.current?.replyTo?.recipients).toEqual(
      expect.arrayContaining(['other@example.test', 'copy@example.test'])
    );
  });
});
