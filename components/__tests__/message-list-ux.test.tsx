import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { MessageList } from '../message-list';
import type { MessageListItem } from '@/lib/types';

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: () => (key: string) => key,
}));

function message(overrides: Partial<MessageListItem> & { id: string; date: Date }): MessageListItem {
  return {
    threadId: overrides.id,
    from: { email: 'sender@example.com', name: 'Sender' },
    to: [{ email: 'me@example.com' }],
    subject: `Subject ${overrides.id}`,
    snippet: '',
    flags: { unread: false, starred: false, important: false, hasAttachments: false },
    size: 100,
    ...overrides,
  };
}

function renderList(ui: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

describe('MessageList navigation and grouping', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => [] }))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ignores j and k while the user types in a contentEditable editor', () => {
    const onMessageClick = vi.fn();
    const messages = [
      message({ id: 'a', date: new Date() }),
      message({ id: 'b', date: new Date() }),
    ];

    renderList(
      <MessageList
        messages={messages}
        selectedIds={new Set()}
        onSelect={vi.fn()}
        onSelectAll={vi.fn()}
        onMessageClick={onMessageClick}
      />
    );

    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    document.body.appendChild(editor);
    fireEvent.keyDown(editor, { key: 'j' });
    expect(onMessageClick).not.toHaveBeenCalled();
    editor.remove();

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onMessageClick).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'j' });
    expect(onMessageClick).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onMessageClick).toHaveBeenCalledWith(messages[0]);
  });

  it('does not open the focused message when Enter is pressed inside an interactive element', () => {
    const onMessageClick = vi.fn();
    const messages = [message({ id: 'a', date: new Date() })];

    renderList(
      <MessageList
        messages={messages}
        selectedIds={new Set()}
        onSelect={vi.fn()}
        onSelectAll={vi.fn()}
        onMessageClick={onMessageClick}
      />
    );

    fireEvent.keyDown(window, { key: 'j' });
    expect(onMessageClick).not.toHaveBeenCalled();

    const button = document.createElement('button');
    const label = document.createElement('span');
    label.textContent = 'Insert template';
    button.appendChild(label);
    document.body.appendChild(button);

    fireEvent.keyDown(label, { key: 'Enter' });
    fireEvent.keyDown(button, { key: 'Enter' });
    expect(onMessageClick).not.toHaveBeenCalled();
    button.remove();

    const link = document.createElement('a');
    link.href = '#';
    document.body.appendChild(link);
    fireEvent.keyDown(link, { key: 'o' });
    expect(onMessageClick).not.toHaveBeenCalled();
    link.remove();

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onMessageClick).toHaveBeenCalledWith(messages[0]);
  });

  it('moves focus with j and k and opens the focused message only with Enter or o', () => {
    const onMessageClick = vi.fn();
    const messages = [
      message({ id: 'a', date: new Date() }),
      message({ id: 'b', date: new Date() }),
    ];

    renderList(
      <MessageList
        messages={messages}
        selectedIds={new Set()}
        onSelect={vi.fn()}
        onSelectAll={vi.fn()}
        onMessageClick={onMessageClick}
      />
    );

    fireEvent.keyDown(window, { key: 'j' });
    fireEvent.keyDown(window, { key: 'j' });
    expect(onMessageClick).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onMessageClick).toHaveBeenLastCalledWith(messages[1]);
    expect(onMessageClick).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'k' });
    expect(onMessageClick).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'o' });
    expect(onMessageClick).toHaveBeenLastCalledWith(messages[0]);
    expect(onMessageClick).toHaveBeenCalledTimes(2);
  });

  it('orders month groups chronologically instead of alphabetically', () => {
    const january = new Date(2024, 0, 15);
    const february = new Date(2024, 1, 15);
    const march = new Date(2024, 2, 15);
    const label = (date: Date) => {
      const month = date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
      return month.charAt(0).toUpperCase() + month.slice(1);
    };
    const messages = [
      message({ id: 'mar', date: march }),
      message({ id: 'feb', date: february }),
      message({ id: 'jan', date: january }),
    ];

    const { rerender } = renderList(
      <MessageList
        messages={messages}
        selectedIds={new Set()}
        onSelect={vi.fn()}
        onSelectAll={vi.fn()}
        onMessageClick={vi.fn()}
        groupBy="date"
      />
    );

    const descending = [label(march), label(february), label(january)].map((text) =>
      screen.getByText(text)
    );
    expect(
      descending[0]!.compareDocumentPosition(descending[1]!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      descending[1]!.compareDocumentPosition(descending[2]!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <QueryClientProvider client={queryClient}>
        <MessageList
          messages={[...messages].reverse()}
          selectedIds={new Set()}
          onSelect={vi.fn()}
          onSelectAll={vi.fn()}
          onMessageClick={vi.fn()}
          groupBy="date"
        />
      </QueryClientProvider>
    );

    const ascending = [label(january), label(february), label(march)].map((text) =>
      screen.getByText(text)
    );
    expect(
      ascending[0]!.compareDocumentPosition(ascending[1]!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      ascending[1]!.compareDocumentPosition(ascending[2]!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('drops the focused row when the folder changes', async () => {
    const onMessageClick = vi.fn();
    const messages = [message({ id: 'a', date: new Date() })];

    const { rerender } = renderList(
      <MessageList
        messages={messages}
        selectedIds={new Set()}
        onSelect={vi.fn()}
        onSelectAll={vi.fn()}
        onMessageClick={onMessageClick}
        folderId="inbox"
      />
    );

    fireEvent.keyDown(window, { key: 'j' });
    expect(onMessageClick).not.toHaveBeenCalled();

    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MessageList
          messages={messages}
          selectedIds={new Set()}
          onSelect={vi.fn()}
          onSelectAll={vi.fn()}
          onMessageClick={onMessageClick}
          folderId="sent"
        />
      </QueryClientProvider>
    );

    await waitFor(() => {
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(onMessageClick).not.toHaveBeenCalled();
    });
  });
});
