import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sidebar } from '../sidebar';
import { SearchBar } from '../search-bar';
import { AccountMenu } from '../account-menu';

const push = vi.fn();
const toastError = vi.fn();

vi.mock('sonner', () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
}));

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: () => (key: string) =>
    ({
      appHeading: 'Mail',
      compose: 'Compose',
      foldersSection: 'Folders',
      settingsLabel: 'Settings',
      defaultAccount: 'Account',
      accountMenu: 'Account menu',
      currentMailbox: 'Current mailbox',
      mailSettings: 'Mail settings',
      manageInStalwart: 'Manage in Stalwart',
      logout: 'Sign out',
      // System folders (role !== 'custom') always render this localized
      // label instead of the server-provided name — see lib/folder-name.ts.
      inbox: 'Inbox',
    })[key] || key,
}));

function renderWithQueryClient(ui: React.ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

describe('Workspace shell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ accounts: [] }) }))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses server folders as the only sidebar message navigation', () => {
    const onFolderSelect = vi.fn();

    renderWithQueryClient(
      <Sidebar
        folders={[{ id: 'inbox-id', name: 'Primary inbox', role: 'inbox', unreadCount: 4, totalCount: 40 }]}
        selectedFolderId="inbox-id"
        onFolderSelect={onFolderSelect}
        onCompose={vi.fn()}
      />
    );

    expect(screen.queryByText('Quick views')).not.toBeInTheDocument();
    // Server-provided name is intentionally ignored for a system-role
    // folder in favor of the localized label (lib/folder-name.ts).
    expect(screen.queryByText('Primary inbox')).not.toBeInTheDocument();
    expect(screen.getByText('Inbox')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Inbox/ }));
    expect(onFolderSelect).toHaveBeenCalledWith('inbox-id');
  });

  it('exposes the global search as a semantic search region', () => {
    const onChange = vi.fn();
    renderWithQueryClient(<SearchBar value="" onChange={onChange} placeholder="Search mail" />);

    const input = screen.getByPlaceholderText('Search mail');
    const searchRegion = screen.getByRole('search');
    expect(searchRegion).toContainElement(input);
    expect(searchRegion).toContainElement(
      screen.getByLabelText('Нажмите слэш, чтобы перейти к поиску')
    );
    expect(input).toHaveAttribute('data-mail-search');

    fireEvent.change(input, { target: { value: 'from:anna@example.com' } });
    expect(onChange).toHaveBeenCalledWith('from:anna@example.com');
  });

  it('shows the current mailbox once and routes account management to Stalwart', async () => {
    const user = userEvent.setup();

    renderWithQueryClient(
      <AccountMenu
        account={{ id: 'account-1', email: 'alexander@example.com', displayName: 'Alexander' }}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Account menu' }));

    expect(screen.getAllByText('alexander@example.com')).toHaveLength(1);

    await user.click(await screen.findByRole('menuitem', { name: 'Manage in Stalwart' }));
    expect(push).toHaveBeenCalledWith('/en/settings/stalwart');
  });

  it('keeps the user signed in on the page when sign-out fails', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 503 }))
    );

    renderWithQueryClient(
      <AccountMenu
        account={{ id: 'account-1', email: 'alexander@example.com', displayName: 'Alexander' }}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Account menu' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));

    expect(toastError).toHaveBeenCalledWith('logoutError');
    expect(push).not.toHaveBeenCalled();
  });

  it('reports a network failure instead of signing the user out', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('failed to fetch');
      })
    );

    renderWithQueryClient(
      <AccountMenu
        account={{ id: 'account-1', email: 'alexander@example.com', displayName: 'Alexander' }}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Account menu' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));

    expect(toastError).toHaveBeenCalledWith('logoutError');
    expect(push).not.toHaveBeenCalled();
  });

  it('routes to the login page after a successful sign-out', async () => {
    const user = userEvent.setup();

    renderWithQueryClient(
      <AccountMenu
        account={{ id: 'account-1', email: 'alexander@example.com', displayName: 'Alexander' }}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Account menu' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));

    expect(toastError).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith('/en/login');
  });

  it('clears Service Worker caches on successful sign-out', async () => {
    const user = userEvent.setup();
    const deleteCache = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', {
      keys: vi.fn().mockResolvedValue(['mail-client-v2', 'other-cache']),
      delete: deleteCache,
    });

    renderWithQueryClient(
      <AccountMenu
        account={{ id: 'account-1', email: 'alexander@example.com', displayName: 'Alexander' }}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Account menu' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));

    expect(deleteCache).toHaveBeenCalledWith('mail-client-v2');
    expect(deleteCache).toHaveBeenCalledWith('other-cache');
    expect(push).toHaveBeenCalledWith('/en/login');
  });

  it('keeps Service Worker caches when sign-out fails', async () => {
    const user = userEvent.setup();
    const deleteCache = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 503 }))
    );
    vi.stubGlobal('caches', {
      keys: vi.fn().mockResolvedValue(['mail-client-v2']),
      delete: deleteCache,
    });

    renderWithQueryClient(
      <AccountMenu
        account={{ id: 'account-1', email: 'alexander@example.com', displayName: 'Alexander' }}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Account menu' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));

    expect(deleteCache).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });
});
