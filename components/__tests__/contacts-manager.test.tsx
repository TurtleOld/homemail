import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContactsManager } from '../contacts-manager';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

/**
 * Renders the contacts manager in a fresh query client.
 *
 * Returns:
 *   The render result.
 */
function renderContactsManager() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ContactsManager />
    </QueryClientProvider>
  );
}

describe('ContactsManager', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('accepts a group hex color character by character before saving', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/contacts/groups' && init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            id: 'group-1',
            name: 'Team',
            color: JSON.parse(String(init.body)).color,
          }),
        };
      }
      return { ok: true, json: async () => [] };
    });
    vi.stubGlobal('fetch', fetchMock);

    renderContactsManager();
    fireEvent.click(screen.getByRole('button', { name: 'groups' }));

    fireEvent.change(screen.getByPlaceholderText('groupNamePlaceholder'), {
      target: { value: 'Team' },
    });
    const colorInput = screen.getAllByRole('textbox')[1] as HTMLInputElement;
    fireEvent.change(colorInput, { target: { value: '#1' } });
    expect(colorInput.value).toBe('#1');
    fireEvent.change(colorInput, { target: { value: '#abcdef' } });
    expect(colorInput.value).toBe('#abcdef');

    fireEvent.click(screen.getByRole('button', { name: 'create' }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/contacts/groups' && init?.method === 'POST'
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall![1]?.body))).toMatchObject({
        name: 'Team',
        color: '#abcdef',
      });
    });
  });
});
