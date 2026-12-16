import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatisticsDashboard } from '../statistics-dashboard';

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: () => (key: string) => key,
}));

/**
 * Builds a statistics response as the route reports it.
 *
 * Args:
 *   truncated: Whether the counters stopped at the sample cap.
 *
 * Returns:
 *   The response body.
 */
function statisticsBody(truncated: boolean) {
  return {
    totalMessages: 100,
    totalUnread: 3,
    totalSent: 12,
    totalDrafts: 1,
    messagesByDay: [{ date: '2026-11-02', incoming: 4, outgoing: 1 }],
    topSenders: [{ email: 'sender@example.test', count: 4 }],
    labelStats: {},
    truncated,
    folderStats: [{ id: 'inbox', name: 'Inbox', role: 'inbox', unreadCount: 3 }],
  };
}

/**
 * Renders the dashboard against a stub statistics endpoint.
 *
 * Args:
 *   truncated: Whether the stubbed response reports a truncated sample.
 */
function renderDashboard(truncated: boolean) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => statisticsBody(truncated) })
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <StatisticsDashboard />
    </QueryClientProvider>
  );
}

describe('StatisticsDashboard', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the truncation notice when the sample stopped at its cap', async () => {
    renderDashboard(true);

    expect(await screen.findByText('totalsTruncated')).toBeInTheDocument();
  });

  it('shows no truncation notice for a complete sample', async () => {
    renderDashboard(false);

    expect(await screen.findByText('sender@example.test')).toBeInTheDocument();
    expect(screen.queryByText('totalsTruncated')).not.toBeInTheDocument();
  });

  it('formats a day bucket on the calendar day the key names', async () => {
    renderDashboard(false);

    // A day key is a calendar day, not an instant: it must not shift a day
    // west of UTC.
    const expected = new Date(2026, 10, 2).toLocaleDateString('en', {
      day: 'numeric',
      month: 'short',
    });
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });
});
