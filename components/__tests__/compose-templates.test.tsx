import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Draft } from '@/lib/types';

const editorState = vi.hoisted(() => ({ html: '' }));

vi.mock('@tiptap/starter-kit', () => ({ default: { configure: () => ({}) } }));

vi.mock('@tiptap/react', () => {
  const chainable: any = new Proxy(function () {}, {
    get: () => () => chainable,
    apply: () => chainable,
  });

  return {
    useEditor: () => ({
      getHTML: () => editorState.html,
      commands: {
        setContent: (value: string) => {
          editorState.html = value;
        },
      },
      on: () => {},
      off: () => {},
      isActive: () => false,
      can: () => chainable,
      chain: () => chainable,
    }),
    EditorContent: () => null,
  };
});

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@/components/contact-autocomplete', () => ({
  ContactAutocomplete: ({
    value,
    onChange,
    placeholder,
  }: {
    value: string;
    onChange: (value: string) => void;
    placeholder: string;
  }) => (
    <input
      aria-label={placeholder}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

import { Compose } from '@/components/compose';

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    id: 'draft-a',
    to: ['recipient@example.test'],
    subject: 'Existing subject',
    html: '<p>Existing body</p>',
    attachments: [],
    ...overrides,
  };
}

describe('Compose email templates', () => {
  beforeEach(() => {
    editorState.html = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/api/mail/templates')) {
          return jsonResponse([
            {
              id: 'template-1',
              name: 'Customer greeting',
              subject: 'Hello {{name}}',
              body: 'Dear {{name}},\nWelcome aboard',
              variables: ['name'],
            },
          ]);
        }
        return jsonResponse({});
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderCompose(queryClient: QueryClient, initialDraft: Draft) {
    return render(
      <QueryClientProvider client={queryClient}>
        <Compose open initialDraft={initialDraft} onClose={() => {}} />
      </QueryClientProvider>
    );
  }

  it('applies a template only from the insert button and keeps draft edits while typing variables', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    renderCompose(queryClient, draft());

    const select = await screen.findByLabelText('templateLabel');
    await waitFor(() => {
      expect(
        Array.from(select.querySelectorAll('option')).map((option) => option.textContent)
      ).toContain('Customer greeting');
    });

    fireEvent.change(select, { target: { value: 'template-1' } });

    expect(screen.getByPlaceholderText('subjectPlaceholder')).toHaveValue('Existing subject');
    expect(editorState.html).toContain('Existing body');

    fireEvent.change(screen.getByLabelText('name'), { target: { value: 'Anna' } });

    expect(screen.getByPlaceholderText('subjectPlaceholder')).toHaveValue('Existing subject');
    expect(editorState.html).toContain('Existing body');
    expect(editorState.html).not.toContain('Dear Anna');

    fireEvent.click(screen.getByRole('button', { name: 'insertTemplate' }));

    await waitFor(() => {
      expect(screen.getByPlaceholderText('subjectPlaceholder')).toHaveValue('Hello Anna');
    });
    expect(editorState.html).toContain('Dear Anna');
    expect(editorState.html).toContain('Welcome aboard');
  });

  it('resets the selected template when another draft is opened', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = renderCompose(queryClient, draft());

    const select = await screen.findByLabelText('templateLabel');
    await waitFor(() => {
      expect(
        Array.from(select.querySelectorAll('option')).map((option) => option.textContent)
      ).toContain('Customer greeting');
    });
    fireEvent.change(select, { target: { value: 'template-1' } });
    expect(screen.getByLabelText('name')).toBeInTheDocument();

    rerender(
      <QueryClientProvider client={queryClient}>
        <Compose open initialDraft={draft({ id: 'draft-b', subject: 'Second subject' })} onClose={() => {}} />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByLabelText('templateLabel')).toHaveValue('');
    });
    expect(screen.queryByLabelText('name')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('subjectPlaceholder')).toHaveValue('Second subject');
  });
});
