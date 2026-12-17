import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
