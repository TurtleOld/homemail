import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { ScheduledSendPanel } from '@/components/scheduled-send-panel';

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function renderPanel() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ScheduledSendPanel open onClose={() => {}} />
    </QueryClientProvider>
  );
}

const supportedCapability = {
  supported: true,
  maxDelayedSend: 86_400,
  futureRelease: true,
};

describe('ScheduledSendPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.cookie = 'csrf_token=test-token';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists held submissions and cancels one', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/scheduled' && (!init?.method || init.method === 'GET')) {
        return jsonResponse({
          items: [
            {
              id: 'sub-1',
              emailId: 'email-1',
              sendAt: '2026-12-20T10:00:00Z',
              undoStatus: 'pending',
              subject: 'Later letter',
              to: [{ email: 'recipient@example.test' }],
            },
          ],
          capability: supportedCapability,
          migrated: [],
        });
      }
      if (url === '/api/mail/scheduled/sub-1/cancel') {
        return jsonResponse({ success: true });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();

    expect(await screen.findByText('Later letter')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }));

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url, init]) =>
        url === '/api/mail/scheduled/sub-1/cancel' && init?.method === 'POST'
      )).toBe(true);
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('cancelSuccess'));
  });

  it('shows the futureRelease hint when the account cannot delay sending', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          items: [],
          capability: {
            supported: false,
            maxDelayedSend: 0,
            futureRelease: false,
            reason: 'future-release-unsupported',
          },
          migrated: [],
        })
      )
    );

    renderPanel();

    expect(await screen.findByText('unavailableHint')).toBeInTheDocument();
    expect(screen.getByText('empty')).toBeInTheDocument();
  });

  it('blocks actions only on the submission row being canceled', async () => {
    let resolveCancel: (value: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/scheduled' && (!init?.method || init.method === 'GET')) {
        return jsonResponse({
          items: [
            {
              id: 'sub-1',
              emailId: 'email-1',
              sendAt: '2026-12-20T10:00:00Z',
              undoStatus: 'pending',
              subject: 'First letter',
              to: [{ email: 'one@example.test' }],
            },
            {
              id: 'sub-2',
              emailId: 'email-2',
              sendAt: '2026-12-21T10:00:00Z',
              undoStatus: 'pending',
              subject: 'Second letter',
              to: [{ email: 'two@example.test' }],
            },
          ],
          capability: supportedCapability,
          migrated: [],
        });
      }
      if (url === '/api/mail/scheduled/sub-1/cancel') {
        return new Promise<Response>((resolve) => {
          resolveCancel = resolve;
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();

    const firstRow = (await screen.findByText('First letter')).closest('li') as HTMLElement;
    const secondRow = screen.getByText('Second letter').closest('li') as HTMLElement;
    fireEvent.click(within(firstRow).getByRole('button', { name: 'cancel' }));

    await waitFor(() => {
      expect(within(firstRow).getByRole('button', { name: 'canceling' })).toBeDisabled();
    });
    expect(within(firstRow).getByRole('button', { name: 'sendNow' })).toBeDisabled();
    expect(within(secondRow).getByRole('button', { name: 'cancel' })).not.toBeDisabled();
    expect(within(secondRow).getByRole('button', { name: 'sendNow' })).not.toBeDisabled();

    resolveCancel(jsonResponse({ success: true }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('cancelSuccess'));
  });

  it('keeps another row blocked when a parallel row request finishes', async () => {
    let resolveFirst: (value: Response) => void = () => {};
    let resolveSecond: (value: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/scheduled' && (!init?.method || init.method === 'GET')) {
        return jsonResponse({
          items: [
            {
              id: 'sub-1',
              emailId: 'email-1',
              sendAt: '2026-12-20T10:00:00Z',
              undoStatus: 'pending',
              subject: 'First letter',
              to: [{ email: 'one@example.test' }],
            },
            {
              id: 'sub-2',
              emailId: 'email-2',
              sendAt: '2026-12-21T10:00:00Z',
              undoStatus: 'pending',
              subject: 'Second letter',
              to: [{ email: 'two@example.test' }],
            },
          ],
          capability: supportedCapability,
          migrated: [],
        });
      }
      if (url === '/api/mail/scheduled/sub-1/cancel') {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      if (url === '/api/mail/scheduled/sub-2/cancel') {
        return new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();

    const firstRow = (await screen.findByText('First letter')).closest('li') as HTMLElement;
    const secondRow = screen.getByText('Second letter').closest('li') as HTMLElement;
    fireEvent.click(within(firstRow).getByRole('button', { name: 'cancel' }));
    await waitFor(() => {
      expect(within(firstRow).getByRole('button', { name: 'canceling' })).toBeDisabled();
    });
    fireEvent.click(within(secondRow).getByRole('button', { name: 'cancel' }));
    await waitFor(() => {
      expect(within(secondRow).getByRole('button', { name: 'canceling' })).toBeDisabled();
    });

    resolveSecond(jsonResponse({ success: true }));
    await waitFor(() => {
      expect(within(secondRow).getByRole('button', { name: 'cancel' })).not.toBeDisabled();
    });
    expect(within(firstRow).getByRole('button', { name: 'canceling' })).toBeDisabled();

    resolveFirst(jsonResponse({ success: true }));
    await waitFor(() => {
      expect(within(firstRow).getByRole('button', { name: 'cancel' })).not.toBeDisabled();
    });
  });

  it('reports an error when retrying leaves the migrated record unresolved', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/scheduled' && init?.method === 'POST') {
        return jsonResponse({ success: true, outcome: 'retained' });
      }
      return jsonResponse({
        items: [],
        capability: supportedCapability,
        migrated: [
          {
            id: 'old-1',
            subject: 'Legacy letter',
            to: ['recipient@example.test'],
            sendAt: '2026-12-20T10:00:00Z',
            status: 'retained',
            reason: 'FUTURERELEASE is not enabled',
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();

    expect(await screen.findByText('Legacy letter')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('retryError');
    });
    expect(toast.success).not.toHaveBeenCalledWith('retrySuccess');
  });

  it('reports retry success from the POST response even when the cache still has the record', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/scheduled' && init?.method === 'POST') {
        return jsonResponse({ success: true, outcome: 'migrated' });
      }
      return jsonResponse({
        items: [],
        capability: supportedCapability,
        migrated: [
          {
            id: 'old-1',
            subject: 'Legacy letter',
            to: ['recipient@example.test'],
            sendAt: '2026-12-20T10:00:00Z',
            status: 'failed',
            reason: 'Delivery failed',
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();

    expect(await screen.findByText('Legacy letter')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('retrySuccess');
    });
    expect(toast.error).not.toHaveBeenCalledWith('retryError');
  });

  it('reports retry outcome from the POST response after the dialog closes', async () => {
    let resolvePost: (value: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/scheduled' && init?.method === 'POST') {
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      }
      return jsonResponse({
        items: [],
        capability: supportedCapability,
        migrated: [
          {
            id: 'old-1',
            subject: 'Legacy letter',
            to: ['recipient@example.test'],
            sendAt: '2026-12-20T10:00:00Z',
            status: 'failed',
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const view = (open: boolean) => (
      <QueryClientProvider client={queryClient}>
        <ScheduledSendPanel open={open} onClose={() => {}} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(true));

    expect(await screen.findByText('Legacy letter')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) => url === '/api/mail/scheduled' && init?.method === 'POST'
        )
      ).toBe(true);
    });
    rerender(view(false));
    resolvePost(jsonResponse({ success: true, outcome: 'migrated' }));

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('retrySuccess');
    });
    expect(toast.error).not.toHaveBeenCalledWith('retryError');
  });

  it('blocks migrated record actions only on the row being retried', async () => {
    let resolvePost: (value: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/scheduled' && init?.method === 'POST') {
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      }
      return jsonResponse({
        items: [],
        capability: supportedCapability,
        migrated: [
          {
            id: 'old-1',
            subject: 'First legacy',
            to: ['one@example.test'],
            sendAt: '2026-12-20T10:00:00Z',
            status: 'failed',
          },
          {
            id: 'old-2',
            subject: 'Second legacy',
            to: ['two@example.test'],
            sendAt: '2026-12-21T10:00:00Z',
            status: 'retained',
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();

    const firstRow = (await screen.findByText('First legacy')).closest('li') as HTMLElement;
    const secondRow = screen.getByText('Second legacy').closest('li') as HTMLElement;
    fireEvent.click(within(firstRow).getByRole('button', { name: 'retry' }));

    await waitFor(() => {
      expect(within(firstRow).getByRole('button', { name: 'retry' })).toBeDisabled();
    });
    expect(within(firstRow).getByRole('button', { name: 'discard' })).toBeDisabled();
    expect(within(secondRow).getByRole('button', { name: 'retry' })).not.toBeDisabled();
    expect(within(secondRow).getByRole('button', { name: 'discard' })).not.toBeDisabled();

    resolvePost(jsonResponse({ success: true, outcome: 'migrated' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('retrySuccess'));
  });

  it('offers only dismiss for uncertain migrated records and discards them', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/scheduled' && init?.method === 'POST') {
        return jsonResponse({ success: true });
      }
      return jsonResponse({
        items: [],
        capability: supportedCapability,
        migrated: [
          {
            id: 'old-1',
            subject: 'Legacy letter',
            to: ['recipient@example.test'],
            sendAt: '2026-12-20T10:00:00Z',
            status: 'needs_review',
            reason: 'Delivery result is unknown',
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderPanel();

    expect(await screen.findByText('Legacy letter')).toBeInTheDocument();
    expect(screen.getByText('migratedNeedsReview')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'retry' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'discard' }));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url, init]) =>
        url === '/api/mail/scheduled' && init?.method === 'POST'
          && JSON.parse(String(init?.body))?.action === 'discard'
      )).toBe(true);
    });
  });
});
