/**
 * Folder management tree in settings.
 *
 * Custom folders with a parentId are shown as a nested tree ordered by
 * sortOrder, can be collapsed and expanded, and a new subfolder can be
 * created under a chosen parent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

let pathname = '/en/settings';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => pathname,
}));

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
    if (namespace === 'settings.folders') {
      const messages: Record<string, string> = {
        expandFolder: 'Expand {name}',
        collapseFolder: 'Collapse {name}',
        create: 'Create',
        namePlaceholder: 'New folder name',
        parentLabel: 'Parent folder',
        noParent: 'None (top level)',
      };
      const template = messages[key] ?? `${namespace}.${key}`;
      return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
        String(values?.[name] ?? '')
      );
    }
    return `${namespace}.${key}`;
  },
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import SettingsPage from '@/app/[locale]/settings/page';

function response(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

const FOLDERS = [
  {
    id: 'projects',
    name: 'Projects',
    role: 'custom',
    unreadCount: 0,
    totalCount: 0,
    sortOrder: 1,
  },
  {
    id: 'zeta',
    name: 'Zeta',
    role: 'custom',
    unreadCount: 0,
    totalCount: 0,
    parentId: 'projects',
    sortOrder: 2,
  },
  {
    id: 'alpha',
    name: 'Alpha',
    role: 'custom',
    unreadCount: 0,
    totalCount: 0,
    parentId: 'projects',
    sortOrder: 1,
  },
  {
    id: 'nested',
    name: 'Nested',
    role: 'custom',
    unreadCount: 0,
    totalCount: 0,
    parentId: 'alpha',
    sortOrder: 1,
  },
];

function renderSettings(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <SettingsPage />
    </QueryClientProvider>
  );
}

function settingsFetch(posted: Array<Record<string, unknown>>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url) === '/api/mail/folders' && init?.method === 'POST') {
      posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return response({ id: 'new', name: 'New', role: 'custom', parentId: 'projects' });
    }
    if (String(url).startsWith('/api/mail/folders')) return response(FOLDERS);
    return response({ theme: 'light', signature: '', signatures: [] });
  });
}

describe('Settings folder tree', () => {
  beforeEach(() => {
    pathname = '/en/settings/folders';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('nests subfolders in sortOrder and collapses the branch', async () => {
    renderSettings(settingsFetch([]));

    const alpha = await screen.findByText('Alpha', { selector: 'span' });
    const zeta = screen.getByText('Zeta', { selector: 'span' });
    expect(alpha.compareDocumentPosition(zeta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const nested = screen.getByText('Nested', { selector: 'span' });
    expect(nested).toBeInTheDocument();
    const alphaRow = alpha.closest('div.rounded-md') as HTMLElement;
    const nestedRow = nested.closest('div.rounded-md') as HTMLElement;
    expect(alphaRow.style.marginLeft).toBe('24px');
    expect(nestedRow.style.marginLeft).toBe('48px');

    const collapse = screen.getByRole('button', { name: 'Collapse Projects' });
    expect(collapse).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(collapse);

    expect(screen.queryByText('Alpha', { selector: 'span' })).not.toBeInTheDocument();
    expect(screen.queryByText('Zeta', { selector: 'span' })).not.toBeInTheDocument();
    expect(screen.queryByText('Nested', { selector: 'span' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Expand Projects' }));
    expect(screen.getByText('Alpha', { selector: 'span' })).toBeInTheDocument();
  });

  it('keeps a subfolder of a system folder nested under that parent', async () => {
    const folders = [
      { id: 'inbox', name: 'Inbox', role: 'inbox', unreadCount: 0, totalCount: 0, sortOrder: 1 },
      {
        id: 'inbox-child',
        name: 'Inbox child',
        role: 'custom',
        unreadCount: 0,
        totalCount: 0,
        parentId: 'inbox',
        sortOrder: 1,
      },
    ];
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).startsWith('/api/mail/folders')) return response(folders);
      return response({ theme: 'light', signature: '', signatures: [] });
    });

    renderSettings(fetchMock);

    const inboxLabel = await screen.findByText('folderRoles.inbox', { selector: 'span' });
    const inboxRow = inboxLabel.closest('div.rounded-md') as HTMLElement;
    expect(within(inboxRow).queryByRole('button', { name: 'settings.folders.edit' })).toBeNull();
    expect(within(inboxRow).queryByRole('button', { name: 'settings.folders.delete' })).toBeNull();

    const childLabel = screen.getByText('Inbox child', { selector: 'span' });
    const childRow = childLabel.closest('div.rounded-md') as HTMLElement;
    expect(childLabel.closest('[class*="ml-6"]')).not.toBeNull();
    expect(within(childRow).getByRole('button', { name: 'settings.folders.edit' })).toBeInTheDocument();
  });

  it('creates a subfolder under the chosen parent', async () => {
    const posted: Array<Record<string, unknown>> = [];
    renderSettings(settingsFetch(posted));

    await screen.findByText('Projects', { selector: 'span' });
    fireEvent.change(screen.getByPlaceholderText('New folder name'), {
      target: { value: 'New' },
    });
    const parentSelect = document.getElementById('new-folder-parent') as HTMLSelectElement;
    fireEvent.change(parentSelect, { target: { value: 'projects' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      expect(posted).toEqual([{ name: 'New', parentId: 'projects' }]);
    });
  });
});
