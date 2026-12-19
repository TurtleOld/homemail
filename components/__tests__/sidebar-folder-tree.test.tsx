/**
 * Nested folder tree of the mail sidebar.
 *
 * Folders with parentId are shown as a tree ordered by sortOrder, and the
 * user can collapse and expand a folder with subfolders. The quota block is
 * shown when the server reports mailbox storage and stays hidden otherwise.
 */

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Sidebar } from '@/components/sidebar';
import type { Folder } from '@/lib/types';

const SIDEBAR_MESSAGES: Record<string, string> = {
  appHeading: 'Mail',
  compose: 'Compose',
  showMoreFolders: 'More',
  showLessFolders: 'Less',
  openMenu: 'Expand menu',
  closeMenu: 'Close menu',
  menuHeading: 'Menu',
  closeMenuAria: 'Close menu',
  expandFolder: 'Expand {name}',
  collapseFolder: 'Collapse {name}',
};

const ROLE_MESSAGES: Record<string, string> = {
  inbox: 'Inbox',
  sent: 'Sent',
  drafts: 'Drafts',
  trash: 'Trash',
  spam: 'Spam',
};

const QUOTA_MESSAGES: Record<string, string> = {
  label: 'Mailbox storage',
  usedOf: '{used} of {limit}',
  available: '{available} available',
  almostFull: 'Almost full',
};

function translate(messages: Record<string, string>) {
  return (key: string, values?: Record<string, unknown>) => {
    const template = messages[key] ?? key;
    return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
      String(values?.[name] ?? '')
    );
  };
}

vi.mock('next-intl', () => ({
  useTranslations: (namespace: string) => {
    if (namespace === 'sidebar') return translate(SIDEBAR_MESSAGES);
    if (namespace === 'folderRoles') return translate(ROLE_MESSAGES);
    if (namespace === 'quota') return translate(QUOTA_MESSAGES);
    return (key: string) => key;
  },
}));

const FOLDERS: Folder[] = [
  { id: 'inbox-1', name: 'Inbox', role: 'inbox', unreadCount: 0, totalCount: 0 },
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

function renderSidebar(quota?: { used: number; hardLimit: number } | null) {
  return render(
    <Sidebar
      folders={FOLDERS}
      selectedFolderId="inbox-1"
      onFolderSelect={vi.fn()}
      onCompose={vi.fn()}
      quota={quota}
    />
  );
}

describe('Sidebar nested folders', () => {
  it('shows subfolders in sortOrder and collapses them on demand', () => {
    renderSidebar();

    fireEvent.click(screen.getByRole('button', { name: /More/ }));

    const alpha = screen.getByText('Alpha');
    const zeta = screen.getByText('Zeta');
    expect(alpha.compareDocumentPosition(zeta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('Nested')).toBeInTheDocument();
    expect(alpha.closest('button')?.className).not.toMatch(/\bml-4\b/);

    const collapse = screen.getByRole('button', { name: 'Collapse Projects' });
    expect(collapse).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(collapse);

    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
    expect(screen.queryByText('Nested')).not.toBeInTheDocument();
    expect(screen.queryByText('Zeta')).not.toBeInTheDocument();

    const expand = screen.getByRole('button', { name: 'Expand Projects' });
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(expand);
    expect(screen.getByText('Alpha')).toBeInTheDocument();
  });

  it('hides custom folders even while one of them is selected', () => {
    render(
      <Sidebar
        folders={FOLDERS}
        selectedFolderId="projects"
        onFolderSelect={vi.fn()}
        onCompose={vi.fn()}
      />
    );

    expect(screen.getByText('Projects')).toBeInTheDocument();
    expect(screen.getByText('Alpha')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Less/ }));

    expect(screen.queryByText('Projects')).not.toBeInTheDocument();
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
  });

  it('renders an archive folder with the archive icon', () => {
    const { container } = render(
      <Sidebar
        folders={[
          { id: 'archive-1', name: 'Archive', role: 'archive', unreadCount: 0, totalCount: 0 },
        ]}
        selectedFolderId="archive-1"
        onFolderSelect={vi.fn()}
        onCompose={vi.fn()}
      />
    );

    expect(container.querySelector('.lucide-archive')).not.toBeNull();
  });
});

describe('Sidebar mailbox quota', () => {
  it('shows the mailbox storage block when the quota is available', () => {
    const used = 512 * 1024 * 1024;
    const hardLimit = 1024 * 1024 * 1024;

    renderSidebar({ used, hardLimit });

    expect(screen.getByText('512 MB of 1 GB')).toBeInTheDocument();
    expect(screen.getByText('512 MB available')).toBeInTheDocument();
  });

  it('hides the quota block when the server reports none', () => {
    renderSidebar(null);

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });
});
