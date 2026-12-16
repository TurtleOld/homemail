import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CustomHotkeysSettings } from '../custom-hotkeys-settings';
import type { CustomHotkey } from '@/lib/hotkeys';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

function response(body: unknown, configured: string) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'x-hotkeys-configured' ? configured : null,
    },
    json: async () => body,
  } as unknown as Response;
}

function renderSettings() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <CustomHotkeysSettings />
    </QueryClientProvider>
  );
}

describe('CustomHotkeysSettings', () => {
  let stored: CustomHotkey[];
  let configured: string;

  beforeEach(() => {
    stored = [{ id: 'compose', action: 'compose', keys: 'ctrl+k', enabled: true }];
    configured = 'true';
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { hotkeys: CustomHotkey[] };
          stored = body.hotkeys;
          return response({ success: true }, configured);
        }
        return response(stored, configured);
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the list empty after the last shortcut is deleted', async () => {
    renderSettings();

    expect(await screen.findByText('actions.compose')).toBeInTheDocument();
    expect(screen.queryByText('actions.reply')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'delete' }));

    await waitFor(() => {
      expect(screen.queryByText('actions.compose')).not.toBeInTheDocument();
    });
    expect(stored).toEqual([]);
  });

  it('does not bring defaults back when the account already saved an empty list', async () => {
    stored = [];
    configured = 'true';

    renderSettings();

    await waitFor(() => {
      expect(screen.queryByText('actions.compose')).not.toBeInTheDocument();
      expect(screen.queryByText('actions.reply')).not.toBeInTheDocument();
    });
  });

  it('shows defaults when the account never saved shortcuts', async () => {
    stored = [];
    configured = 'false';

    renderSettings();

    expect(await screen.findByText('actions.compose')).toBeInTheDocument();
    expect(screen.getByText('actions.reply')).toBeInTheDocument();
  });
});
