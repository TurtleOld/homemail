import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const push = vi.fn();
let pathname = '/en/settings';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => pathname,
}));

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: (namespace: string) => (key: string) => `${namespace}.${key}`,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import SettingsPage from '@/app/[locale]/settings/page';

function response(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function baseSettings(overrides: Record<string, unknown> = {}) {
  return {
    theme: 'light',
    signature: '',
    signatures: [],
    autoReply: { enabled: false, subject: '', message: '' },
    customTheme: undefined,
    ...overrides,
  };
}

function renderSettings() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <SettingsPage />
    </QueryClientProvider>
  );
}

describe('Settings page actions', () => {
  beforeEach(() => {
    push.mockClear();
    pathname = '/en/settings';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('shows a back to mail button on the mobile settings screen', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(baseSettings()))
    );

    renderSettings();

    const back = await screen.findByRole('button', { name: 'settings.shell.backToMail' });
    expect(back.className).not.toContain('max-lg:hidden');
    fireEvent.click(back);
    expect(push).toHaveBeenCalledWith('/en/mail');
  });

  it('opens the folder edit dialog and saves the new name and parent', async () => {
    pathname = '/en/settings/folders';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/mail/folders/f1')) {
        expect(init?.method).toBe('PUT');
        return response({ id: 'f1', name: 'Work', role: 'custom' });
      }
      if (String(url).startsWith('/api/mail/folders')) {
        return response([
          { id: 'f1', name: 'Work', role: 'custom', unreadCount: 0, totalCount: 0 },
          { id: 'f2', name: 'Family', role: 'custom', unreadCount: 0, totalCount: 0 },
        ]);
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const workLabel = await screen.findByText('Work', { selector: 'span' });
    const workRow = workLabel.closest('div.rounded-md') as HTMLElement;
    fireEvent.click(within(workRow).getByRole('button', { name: 'settings.folders.edit' }));

    expect(await screen.findByText('settings.folders.editTitle')).toBeInTheDocument();
    const parentSelect = document.getElementById('edit-folder-parent') as HTMLSelectElement;
    expect(parentSelect).not.toBeNull();
    fireEvent.change(parentSelect, { target: { value: 'f2' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      const putCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url).includes('/api/mail/folders/f1') && init?.method === 'PUT'
      );
      expect(putCall).toBeTruthy();
      expect(JSON.parse(String(putCall![1]?.body))).toEqual({
        name: 'Work',
        parentId: 'f2',
      });
    });
  });

  it('accepts hex color input character by character', async () => {
    pathname = '/en/settings/theme';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(baseSettings({ theme: 'light' })))
    );

    renderSettings();

    await screen.findByRole('heading', { name: 'settings.theme.heading' });
    fireEvent.click(screen.getByRole('button', { name: 'settings.theme.showSettings' }));
    const input = screen.getByLabelText('settings.theme.primaryColor');
    expect(input).toHaveValue('#337147');

    fireEvent.change(input, { target: { value: '#1' } });
    expect(input).toHaveValue('#1');

    fireEvent.change(input, { target: { value: '#123456' } });
    expect(input).toHaveValue('#123456');
  });

  it('lets the messages per page input be cleared before typing a new value', async () => {
    pathname = '/en/settings/interface';
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return response(JSON.parse(String(init.body)));
      }
      return response(baseSettings({ ui: { messagesPerPage: 50, density: 'comfortable', sortBy: 'date', sortOrder: 'desc', groupBy: 'none' } }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const input = (await screen.findByLabelText('settings.interface.messagesPerPage')) as HTMLInputElement;
    expect(input.value).toBe('50');
    fireEvent.change(input, { target: { value: '' } });
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: '25' } });
    expect(input.value).toBe('25');
  });

  it('clears the saved custom theme when selecting a plain base theme', async () => {
    pathname = '/en/settings/theme';
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return response(JSON.parse(String(init.body)));
      }
      return response(
        baseSettings({
          theme: 'light',
          customTheme: { name: 'sage', colors: { primary: '#589d6f' } },
        })
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    await screen.findByRole('heading', { name: 'settings.theme.heading' });
    fireEvent.click(screen.getByRole('button', { name: /settings.theme.dark/ }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/settings' && init?.method === 'POST'
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall![1]?.body))).toMatchObject({
        theme: 'dark',
        customTheme: null,
      });
    });
  });

  it('saves the undo send window from the advanced mail settings', async () => {
    pathname = '/en/settings/advanced';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        return response({
          enabled: false,
          email: '',
          keepCopy: true,
          activeScript: null,
          conflict: false,
        });
      }
      if (init?.method === 'POST') {
        return response({ ...baseSettings({ undoSendSeconds: 10 }) });
      }
      return response(baseSettings({ undoSendSeconds: 5 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const select = await screen.findByLabelText('settings.advanced.undoSendLabel');
    expect(select).toHaveValue('5');
    fireEvent.change(select, { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/settings' && init?.method === 'POST'
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall![1]?.body))).toMatchObject({ undoSendSeconds: 10 });
    });
  });
});
