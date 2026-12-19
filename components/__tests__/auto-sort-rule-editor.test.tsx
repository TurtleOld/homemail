import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  afterEach(() => {
    vi.unstubAllGlobals();
  });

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
    expect(screen.queryByRole('option', { name: 'forward' })).not.toBeInTheDocument();
  });

  it('picks a label action from the server labels instead of free text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => [
          { id: 'label-1', name: 'Work', color: '#112233', createdAt: new Date(), updatedAt: new Date() },
          { id: 'label-2', name: 'Urgent', color: '#445566', createdAt: new Date(), updatedAt: new Date() },
        ],
      }))
    );
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <AutoSortRuleEditor open onClose={vi.fn()} onSave={onSave} folders={FOLDERS} />
    );

    fireEvent.change(screen.getAllByRole('combobox')[2]!, { target: { value: 'label' } });
    const select = screen.getAllByRole('combobox').at(-1)!;
    await waitFor(() => expect(screen.getByRole('option', { name: 'Work' })).toBeInTheDocument());
    fireEvent.change(select, { target: { value: 'label-2' } });
    fireEvent.change(screen.getByPlaceholderText('namePlaceholder'), {
      target: { value: 'Label rule' },
    });
    fireEvent.change(screen.getByPlaceholderText('valuePlaceholder'), {
      target: { value: 'sender@example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]![0].actions).toEqual([
      { type: 'label', payload: { labelIds: ['label-2'] } },
    ]);
  });

  it('keeps unsaved edits when the folder list is refetched', () => {
    const { rerender } = render(
      <AutoSortRuleEditor open onClose={vi.fn()} onSave={vi.fn()} folders={FOLDERS} />
    );
    const nameInput = screen.getByPlaceholderText('namePlaceholder');
    fireEvent.change(nameInput, { target: { value: 'Draft rule' } });

    rerender(
      <AutoSortRuleEditor
        open
        onClose={vi.fn()}
        onSave={vi.fn()}
        folders={[...FOLDERS]}
      />
    );

    expect(screen.getByPlaceholderText('namePlaceholder')).toHaveValue('Draft rule');
  });

  it('keeps the dialog open when saving fails and does not reset the day input on Backspace', async () => {
    const onClose = vi.fn();
    const onSave = vi.fn().mockRejectedValue(new Error('save failed'));
    render(
      <AutoSortRuleEditor open onClose={onClose} onSave={onSave} folders={FOLDERS} />
    );

    fireEvent.change(screen.getAllByRole('combobox')[2]!, { target: { value: 'autoArchive' } });
    const daysInput = screen.getByPlaceholderText('daysPlaceholder') as HTMLInputElement;
    fireEvent.change(daysInput, { target: { value: '14' } });
    expect(daysInput.value).toBe('14');
    fireEvent.change(daysInput, { target: { value: '' } });
    expect(daysInput.value).toBe('');

    fireEvent.change(screen.getByPlaceholderText('namePlaceholder'), {
      target: { value: 'Archive rule' },
    });
    fireEvent.change(screen.getByPlaceholderText('valuePlaceholder'), {
      target: { value: 'sender@example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith('save failed'));
    expect(onClose).not.toHaveBeenCalled();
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

  it('stops polling a preview job when the dialog closes', async () => {
    vi.useFakeTimers();
    try {
      const jobsCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
        fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/mail/filters/rules/jobs'));
      const fetchMock = vi.fn(async (url: string) => {
        if (url === '/api/mail/labels') return { ok: true, json: async () => [] };
        if (url === '/api/mail/filters/rules/preview') {
          return { ok: true, json: async () => ({ jobId: 'job-1' }) };
        }
        if (url.startsWith('/api/mail/filters/rules/jobs')) {
          return { ok: true, json: async () => ({ id: 'job-1', status: 'processing' }) };
        }
        return { ok: true, json: async () => [] };
      });
      vi.stubGlobal('fetch', fetchMock);
      const { rerender } = render(
        <AutoSortRuleEditor open onClose={vi.fn()} onSave={vi.fn()} folders={FOLDERS} />
      );
      fireEvent.change(screen.getByPlaceholderText('valuePlaceholder'), {
        target: { value: 'sender@example.test' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'checkMatches' }));
      await vi.advanceTimersByTimeAsync(2000);

      const callsWhileOpen = jobsCalls(fetchMock).length;
      expect(callsWhileOpen).toBeGreaterThan(0);

      rerender(<AutoSortRuleEditor open={false} onClose={vi.fn()} onSave={vi.fn()} folders={FOLDERS} />);
      await vi.advanceTimersByTimeAsync(6000);

      expect(jobsCalls(fetchMock)).toHaveLength(callsWhileOpen);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling a preview job when the edited rule changes', async () => {
    vi.useFakeTimers();
    try {
      const jobsCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
        fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/mail/filters/rules/jobs'));
      const fetchMock = vi.fn(async (url: string) => {
        if (url === '/api/mail/labels') return { ok: true, json: async () => [] };
        if (url === '/api/mail/filters/rules/preview') {
          return { ok: true, json: async () => ({ jobId: 'job-1' }) };
        }
        if (url.startsWith('/api/mail/filters/rules/jobs')) {
          return { ok: true, json: async () => ({ id: 'job-1', status: 'processing' }) };
        }
        return { ok: true, json: async () => [] };
      });
      vi.stubGlobal('fetch', fetchMock);
      const firstRule: AutoSortRule = {
        id: 'rule-1',
        name: 'First',
        enabled: true,
        conditions: {
          logic: 'AND',
          conditions: [
            { field: 'from', operator: 'contains', value: 'sender@example.test', caseSensitive: false },
          ],
        },
        actions: [{ type: 'delete' }],
        priority: 0,
        applyToExisting: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const { rerender } = render(
        <AutoSortRuleEditor open existingRule={firstRule} onClose={vi.fn()} onSave={vi.fn()} folders={FOLDERS} />
      );
      fireEvent.click(screen.getByRole('button', { name: 'checkMatches' }));
      await vi.advanceTimersByTimeAsync(2000);

      const callsWhileOpen = jobsCalls(fetchMock).length;
      expect(callsWhileOpen).toBeGreaterThan(0);

      rerender(
        <AutoSortRuleEditor
          open
          existingRule={{ ...firstRule, id: 'rule-2', name: 'Second' }}
          onClose={vi.fn()}
          onSave={vi.fn()}
          folders={FOLDERS}
        />
      );
      await vi.advanceTimersByTimeAsync(6000);

      expect(jobsCalls(fetchMock)).toHaveLength(callsWhileOpen);
    } finally {
      vi.useRealTimers();
    }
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
