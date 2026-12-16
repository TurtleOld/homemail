import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
vi.mock('@/components/compose', () => ({
  Compose: ({ open }: { open: boolean }) =>
    open ? <div data-testid="compose-open" /> : null,
}));

class FakeEventSource {
  static CLOSED = 2;
  static instances = 0;
  static latest: FakeEventSource | null = null;
  readyState = 1;
  addEventListener() {}
  close() {}
  onerror: (() => void) | null = null;
  constructor() {
    FakeEventSource.instances += 1;
    FakeEventSource.latest = this;
  }
}

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
  } as unknown as Response;
}

describe('Mail workspace custom hotkeys', () => {
  beforeEach(() => {
    FakeEventSource.instances = 0;
    FakeEventSource.latest = null;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/api/settings/hotkeys')) {
          return jsonResponse([
            { id: 'compose', action: 'compose', keys: 'x', enabled: true },
            { id: 'reply', action: 'reply', keys: 'r', enabled: true },
            { id: 'forward', action: 'forward', keys: 'f', enabled: true },
            { id: 'delete', action: 'delete', keys: 'delete,backspace', enabled: true },
          ]);
        }
        if (String(url).includes('/api/settings')) {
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
        if (String(url).includes('/api/mail/folders')) {
          return jsonResponse([
            { id: 'inbox', name: 'Inbox', role: 'inbox', unreadCount: 0, totalCount: 0 },
          ]);
        }
        if (String(url).includes('/api/mail/messages')) {
          return jsonResponse({ messages: [], nextCursor: undefined });
        }
        if (String(url).includes('/api/mail/status')) {
          return jsonResponse({ smtp: 'up', imapJmap: 'up', updatedAt: '' });
        }
        if (String(url).includes('/api/auth/me')) {
          return jsonResponse({ id: 'account', email: 'me@example.com', displayName: 'Me' });
        }
        return jsonResponse([]);
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens the composer with the user-assigned key binding', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <MailLayout>
          <div />
        </MailLayout>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(queryClient.getQueryData(['hotkeys'])).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'compose', keys: 'x' })])
      );
    });

    fireEvent.keyDown(document, { key: 'x', code: 'KeyX' });

    expect(await screen.findByTestId('compose-open')).toBeInTheDocument();
  });

  it('reconnects the realtime stream after the browser comes back online', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <MailLayout>
          <div />
        </MailLayout>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(FakeEventSource.instances).toBe(1);
    });

    window.dispatchEvent(new Event('online'));

    await waitFor(() => {
      expect(FakeEventSource.instances).toBeGreaterThan(1);
    });
  });

  it('keeps default shortcuts disabled while the hotkeys request is pending', async () => {
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (String(url).includes('/api/settings/hotkeys')) {
          return new Promise<Response>(() => {});
        }
        return originalFetch(url, init);
      })
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <MailLayout>
          <div />
        </MailLayout>
      </QueryClientProvider>
    );

    fireEvent.keyDown(document, { key: 'k', code: 'KeyK', ctrlKey: true });

    expect(screen.queryByTestId('compose-open')).not.toBeInTheDocument();
  });

  it('keeps default shortcuts disabled when the hotkeys endpoint fails', async () => {
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (String(url).includes('/api/settings/hotkeys')) {
          return Promise.resolve({ ok: false, status: 500 } as Response);
        }
        return originalFetch(url, init);
      })
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <MailLayout>
          <div />
        </MailLayout>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(queryClient.getQueryData(['hotkeys'])).toEqual([]);
    });

    fireEvent.keyDown(document, { key: 'k', code: 'KeyK', ctrlKey: true });

    expect(screen.queryByTestId('compose-open')).not.toBeInTheDocument();
  });

  it('maps saved cmd abbreviations to the meta modifier', async () => {
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes('/api/settings/hotkeys')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'true' },
            json: async () => [
              { id: 'compose', action: 'compose', keys: 'cmd+k', enabled: true },
            ],
          } as unknown as Response;
        }
        return originalFetch(url, init);
      })
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <MailLayout>
          <div />
        </MailLayout>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(queryClient.getQueryData(['hotkeys'])).toEqual([
        expect.objectContaining({ id: 'compose', keys: 'cmd+k' }),
      ]);
    });

    fireEvent.keyDown(document, { key: 'k', code: 'KeyK', metaKey: true });

    expect(await screen.findByTestId('compose-open')).toBeInTheDocument();
  });

  it('cancels a pending reconnect timer when the browser fires online', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <MailLayout>
          <div />
        </MailLayout>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(FakeEventSource.instances).toBe(1);
    });

    vi.useFakeTimers();
    try {
      act(() => {
        const source = FakeEventSource.latest!;
        source.readyState = FakeEventSource.CLOSED;
        source.onerror?.();
      });
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      expect(FakeEventSource.instances).toBe(2);

      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(FakeEventSource.instances).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
