import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoArchiveSettings } from '../auto-archive-settings';

vi.mock('next-intl', () => ({
  useTranslations: (namespace?: string) => (key: string) =>
    namespace === 'folderRoles' && key === 'inbox' ? 'Inbox' : key,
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

describe('AutoArchiveSettings', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => [
          { id: 'custom-1', name: 'Projects', role: 'custom', unreadCount: 0, totalCount: 0 },
          { id: 'mailbox-inbox', name: 'Inbox', role: 'inbox', unreadCount: 0, totalCount: 0 },
        ],
      }))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('selects the real inbox mailbox in the folder dropdown', async () => {
    renderWithQueryClient(<AutoArchiveSettings />);

    const select = await screen.findByRole('combobox');
    await waitFor(() => {
      expect(select).toHaveValue('mailbox-inbox');
    });
  });

  it('lets the day input be cleared without snapping back to the default', async () => {
    renderWithQueryClient(<AutoArchiveSettings />);
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    expect(input).toHaveValue(30);

    fireEvent.change(input, { target: { value: '' } });
    expect(input).toHaveValue(null);

    fireEvent.change(input, { target: { value: '7' } });
    expect(input).toHaveValue(7);
  });
});
