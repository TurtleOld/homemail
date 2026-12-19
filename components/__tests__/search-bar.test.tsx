import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SearchBar } from '../search-bar';

const toastError = vi.fn();

vi.mock('sonner', () => ({
  toast: { error: (...args: unknown[]) => toastError(...args), success: vi.fn() },
}));

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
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

/**
 * Wraps SearchBar in local state so input changes behave like typing.
 *
 * Args:
 *   initialValue: Initial query value.
 *   onFilterChange: Callback receiving the parsed filter.
 *
 * Returns:
 *   The controlled search bar.
 */
function Harness({
  initialValue,
  onFilterChange,
}: {
  initialValue: string;
  onFilterChange: (quickFilter?: string, filterGroup?: unknown) => void;
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <SearchBar
      value={value}
      onChange={setValue}
      onFilterChange={onFilterChange as never}
      placeholder="Search mail"
    />
  );
}

describe('SearchBar', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'DELETE' || url.includes('/api/mail/filters')) {
          if (init?.method === 'DELETE') {
            return { ok: true, json: async () => ({ success: true }) };
          }
          if (url.includes('/api/mail/filters') && (!init?.method || init.method === 'GET')) {
            return {
              ok: true,
              json: async () => [{ id: 'filter-1', name: 'Invoices', query: 'from:billing@example.test' }],
            };
          }
        }
        return { ok: true, json: async () => [] };
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('clears the structured filter when the input is emptied with Backspace', () => {
    const onFilterChange = vi.fn();

    renderWithQueryClient(
      <Harness initialValue="from:alice@example.test" onFilterChange={onFilterChange} />
    );
    onFilterChange.mockClear();

    fireEvent.change(screen.getByPlaceholderText('Search mail'), { target: { value: '' } });

    expect(onFilterChange).toHaveBeenCalledWith(undefined, undefined);
  });

  it('deletes a saved search from the search panel', async () => {
    const user = userEvent.setup();
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;

    renderWithQueryClient(<SearchBar value="" onChange={vi.fn()} placeholder="Search mail" />);

    await user.click(screen.getByTitle('helpAndSaved'));
    await screen.findByText('Invoices');
    await user.click(screen.getByTitle('deleteSavedSearch'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/mail/filters?id=filter-1',
        expect.objectContaining({ method: 'DELETE' })
      );
    });
  });

  it('keeps unsupported advanced fields out of the help panel and closes it on Escape or an outside click', async () => {
    const user = userEvent.setup();
    renderWithQueryClient(<SearchBar value="" onChange={vi.fn()} placeholder="Search mail" />);

    await user.click(screen.getByTitle('helpAndSaved'));
    await user.click(await screen.findByRole('menuitem', { name: 'helpMenuItem' }));

    expect(screen.getByText('helpTitle')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('filename:');
    expect(document.body.textContent).not.toContain('attachment:');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('helpTitle')).not.toBeInTheDocument();

    await user.click(screen.getByTitle('helpAndSaved'));
    await user.click(await screen.findByRole('menuitem', { name: 'helpMenuItem' }));
    expect(screen.getByText('helpTitle')).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByText('helpTitle')).not.toBeInTheDocument();
  });

  it('reports save and delete errors for saved searches', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'DELETE' || init?.method === 'POST') {
          return { ok: false, status: 500, json: async () => ({ error: 'failed' }) };
        }
        if (url.includes('/api/mail/filters')) {
          return {
            ok: true,
            json: async () => [{ id: 'filter-1', name: 'Invoices', query: 'from:billing@example.test' }],
          };
        }
        return { ok: true, json: async () => [] };
      })
    );

    const { unmount } = renderWithQueryClient(
      <SearchBar value="" onChange={vi.fn()} placeholder="Search mail" />
    );
    await user.click(screen.getByTitle('helpAndSaved'));
    await screen.findByText('Invoices');
    await user.click(screen.getByTitle('deleteSavedSearch'));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('deleteSavedError'));
    unmount();

    toastError.mockClear();
    renderWithQueryClient(<SearchBar value="invoice" onChange={vi.fn()} placeholder="Search mail" />);
    fireEvent.click(screen.getByTitle('saveSearch'));
    fireEvent.change(screen.getByPlaceholderText('searchNamePlaceholder'), {
      target: { value: 'Invoices' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'save' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('saveError'));
  });
});
