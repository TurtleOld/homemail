import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LabelsManager } from '../labels-manager';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

/**
 * Renders the labels manager with a supplied query client.
 *
 * Args:
 *   client: Query client whose cache is inspected by the test.
 *
 * Returns:
 *   The render result.
 */
function renderLabelsManager(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <LabelsManager />
    </QueryClientProvider>
  );
}

describe('LabelsManager', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('accepts a hex color character by character and refreshes message caches after changes', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            id: 'label-1',
            name: 'Work',
            color: JSON.parse(String(init.body)).color,
            createdAt: new Date(),
            updatedAt: new Date(),
          }),
        };
      }
      return { ok: true, json: async () => [] };
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    renderLabelsManager(client);
    await screen.findByText('empty');
    fireEvent.click(screen.getByRole('button', { name: 'add' }));

    fireEvent.change(screen.getByPlaceholderText('namePlaceholder'), {
      target: { value: 'Work' },
    });
    const colorInput = screen.getAllByRole('textbox')[1] as HTMLInputElement;
    fireEvent.change(colorInput, { target: { value: '#1' } });
    expect(colorInput.value).toBe('#1');
    fireEvent.change(colorInput, { target: { value: '#123456' } });
    expect(colorInput.value).toBe('#123456');

    fireEvent.click(screen.getByRole('button', { name: 'create' }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall![1]?.body))).toEqual({
        name: 'Work',
        color: '#123456',
      });
    });
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['messages'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['mail-quota'] });
    });
  });
});
