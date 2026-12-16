import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionManager } from '../subscription-manager';

vi.mock('next-intl', () => ({
  useLocale: () => 'ru',
  useTranslations: () => (key: string) => key,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

/**
 * Renders a component inside a query client.
 *
 * Args:
 *   ui: Component under test.
 *
 * Returns:
 *   The render result.
 */
function renderWithQueryClient(ui: React.ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

const subscription = {
  id: 'sub-1',
  senderEmail: 'news@example.test',
  senderName: 'News',
  unsubscribeUrl: 'https://example.test/unsubscribe?id=1',
  lastMessageDate: new Date('2026-10-01T10:00:00Z'),
  messageCount: 3,
  isActive: true,
  createdAt: new Date('2026-09-01T10:00:00Z'),
  updatedAt: new Date('2026-10-01T10:00:00Z'),
};

describe('SubscriptionManager', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            success: true,
            unsubscribed: 1,
            unsubscribeUrls: [subscription.unsubscribeUrl],
          }),
        };
      }
      return { ok: true, json: async () => [subscription] };
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('marks the subscription unsubscribed when its unsubscribe link is followed', async () => {
    const user = userEvent.setup();
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    renderWithQueryClient(<SubscriptionManager />);

    const button = await screen.findByRole('button', { name: 'unsubscribe' });
    await user.click(button);

    expect(openSpy).toHaveBeenCalledWith(
      subscription.unsubscribeUrl,
      '_blank',
      'noopener,noreferrer'
    );
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/subscriptions',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ subscriptionIds: ['sub-1'] }),
        })
      );
    });
  });
});
