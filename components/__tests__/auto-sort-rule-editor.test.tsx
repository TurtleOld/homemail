import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AutoSortRuleEditor } from '../auto-sort-rule-editor';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

describe('AutoSortRuleEditor', () => {
  it('offers the delete action in the action selector', async () => {
    render(
      <AutoSortRuleEditor
        open
        onClose={vi.fn()}
        onSave={vi.fn()}
        folders={[
          { id: 'inbox-id', name: 'Inbox', role: 'inbox', unreadCount: 0, totalCount: 0 },
        ]}
      />
    );

    expect(await screen.findByRole('option', { name: 'delete' })).toBeInTheDocument();
  });
});
