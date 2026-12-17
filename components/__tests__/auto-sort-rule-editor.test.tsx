import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AutoSortRule } from '@/lib/types';
import { AutoSortRuleEditor } from '../auto-sort-rule-editor';

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('sonner', () => ({ toast: toastMocks }));

const FOLDERS = [
  { id: 'inbox-id', name: 'Inbox', role: 'inbox' as const, unreadCount: 0, totalCount: 0 },
];

describe('AutoSortRuleEditor', () => {
  it('offers the delete action in the action selector', async () => {
    render(
      <AutoSortRuleEditor
        open
        onClose={vi.fn()}
        onSave={vi.fn()}
        folders={FOLDERS}
      />
    );

    expect(await screen.findByRole('option', { name: 'delete' })).toBeInTheDocument();
  });

  it('saves a tags condition with comma-separated label names as an array', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <AutoSortRuleEditor
        open
        onClose={vi.fn()}
        onSave={onSave}
        folders={FOLDERS}
      />
    );

    expect(await screen.findByRole('option', { name: 'field.tags' })).toBeInTheDocument();
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'tags' } });
    fireEvent.change(screen.getByPlaceholderText('namePlaceholder'), {
      target: { value: 'Tagged mail' },
    });
    fireEvent.change(screen.getByPlaceholderText('tagsPlaceholder'), {
      target: { value: 'Work, Urgent' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]![0].conditions).toEqual({
      logic: 'AND',
      conditions: [
        {
          field: 'tags',
          operator: 'contains',
          value: ['Work', 'Urgent'],
          caseSensitive: false,
        },
      ],
    });
  });

  it('does not save a tags condition whose comma-separated list is empty', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <AutoSortRuleEditor
        open
        onClose={vi.fn()}
        onSave={onSave}
        folders={FOLDERS}
      />
    );

    expect(await screen.findByRole('option', { name: 'field.tags' })).toBeInTheDocument();
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'tags' } });
    fireEvent.change(screen.getByPlaceholderText('namePlaceholder'), {
      target: { value: 'Broken tags' },
    });
    fireEvent.change(screen.getByPlaceholderText('tagsPlaceholder'), {
      target: { value: ',' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith('queryRequired'));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('rejects the whole form when a valid condition is combined with an empty tags condition', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const rule: AutoSortRule = {
      id: 'rule-1',
      name: 'Alice labeled',
      enabled: true,
      conditions: {
        logic: 'AND',
        conditions: [
          {
            field: 'from',
            operator: 'contains',
            value: 'alice@example.com',
            caseSensitive: false,
          },
          { field: 'tags', operator: 'contains', value: ',', caseSensitive: false },
        ],
      },
      actions: [{ type: 'delete' }],
      priority: 0,
      applyToExisting: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    render(
      <AutoSortRuleEditor
        open
        existingRule={rule}
        onClose={vi.fn()}
        onSave={onSave}
        folders={FOLDERS}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith('queryRequired'));
    expect(onSave).not.toHaveBeenCalled();
  });
});
