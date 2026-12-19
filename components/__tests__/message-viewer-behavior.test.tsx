import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { MessageViewer } from '../message-viewer';
import type { MessageDetail } from '@/lib/types';

const toastError = vi.fn();

vi.mock('next/navigation', () => ({
  useParams: () => ({ locale: 'en' }),
}));

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('@/lib/hooks', () => ({
  useLocaleSettings: () => ({
    language: 'en',
    dateFormat: 'MM/DD/YYYY',
    timeFormat: '24h',
    timezone: 'UTC',
  }),
}));

vi.mock('../attachment-preview', () => ({ AttachmentPreview: () => null }));
vi.mock('../message-translator', () => ({ MessageTranslator: () => null }));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: (...args: unknown[]) => toastError(...args),
  },
}));

function detail(overrides: Partial<MessageDetail> = {}): MessageDetail {
  return {
    id: 'msg-1',
    threadId: 'thread-1',
    from: { email: 'sender@example.com', name: 'Sender' },
    to: [{ email: 'me@example.com', name: 'Me' }],
    cc: [],
    bcc: [],
    replyTo: [],
    subject: 'Quarterly update',
    date: new Date('2026-04-10T12:00:00.000Z'),
    flags: { unread: false, starred: false, important: false, hasAttachments: false },
    attachments: [],
    body: { text: 'Message body', html: '<p>Message body</p>' },
    labels: [],
    ...overrides,
  };
}

function renderViewer(ui: ReactNode, queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return {
    queryClient,
    ...render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>),
  };
}

describe('MessageViewer behaviour', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    document.documentElement.classList.remove('dark');
  });

  it('writes label changes to the message cache key used by the reader', async () => {
    const message = detail({ labels: ['label-1'] });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['message', 'msg-1'], message);
    queryClient.setQueryData(['messages', 'msg-1'], message);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).endsWith('/api/mail/labels')) {
          return {
            ok: true,
            status: 200,
            json: async () => [
              { id: 'label-1', name: 'Work', color: '#112233', createdAt: new Date(), updatedAt: new Date() },
            ],
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      })
    );

    renderViewer(<MessageViewer message={message} />, queryClient);

    expect(await screen.findByText('Work')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'removeLabel' }));

    await waitFor(() => {
      const updated = queryClient.getQueryData<MessageDetail>(['message', 'msg-1']);
      expect(updated?.labels).toEqual([]);
    });
    expect(
      queryClient.getQueryData<MessageDetail>(['messages', 'msg-1'])?.labels
    ).toEqual(['label-1']);
  });

  it('sends a point label removal so labels added elsewhere are preserved', async () => {
    const message = detail({ labels: ['label-1', 'label-2'] });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['message', 'msg-1'], message);
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (String(url).endsWith('/api/mail/labels')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              id: 'label-1',
              name: 'Work',
              color: '#112233',
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ],
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    renderViewer(<MessageViewer message={message} />, queryClient);

    expect(await screen.findByText('Work')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'removeLabel' }));

    await waitFor(() => {
      expect(
        queryClient.getQueryData<MessageDetail>(['message', 'msg-1'])?.labels,
      ).toEqual(['label-2']);
    });
    const labelCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/api/mail/messages/msg-1/labels'),
    );
    expect(labelCall).toBeDefined();
    expect(JSON.parse(String(labelCall![1]?.body))).toEqual({
      removeLabelIds: ['label-1'],
    });
  });

  it('reports a failed flag mutation instead of applying the optimistic star', async () => {
    const onStar = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/flags')) {
          return { ok: false, status: 500, json: async () => ({ error: 'nope' }) };
        }
        return { ok: true, status: 200, json: async () => [] };
      })
    );

    renderViewer(<MessageViewer message={detail()} onStar={onStar} />);

    fireEvent.click(screen.getByRole('button', { name: 'addToFavorites' }));

    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith('flagUpdateError');
    });
    expect(onStar).not.toHaveBeenCalled();
  });

  it('does not mark a message read when the flag request fails', async () => {
    const onMarkRead = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/flags')) {
          return { ok: false, status: 500, json: async () => ({ error: 'nope' }) };
        }
        return { ok: true, status: 200, json: async () => [] };
      })
    );

    renderViewer(
      <MessageViewer
        message={detail({ flags: { unread: true, starred: false, important: false, hasAttachments: false } })}
        onMarkRead={onMarkRead}
      />
    );

    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith('markReadError');
    });
    expect(onMarkRead).not.toHaveBeenCalled();
  });

  it('hides inline cid images from the attachment list', async () => {
    renderViewer(
      <MessageViewer
        message={detail({
          attachments: [
            {
              id: 'inline-1',
              filename: 'logo.png',
              mime: 'image/png',
              size: 10,
              disposition: 'inline',
            },
            {
              id: 'att-1',
              filename: 'report.pdf',
              mime: 'application/pdf',
              size: 20,
              disposition: 'attachment',
            },
          ],
        })}
      />
    );

    expect(await screen.findByText('report.pdf')).toBeInTheDocument();
    expect(screen.queryByText('logo.png')).not.toBeInTheDocument();
  });

  it('offers moving a message to spam and back through the overflow menu', async () => {
    const user = userEvent.setup();
    const onSpam = vi.fn();
    const onNotSpam = vi.fn();
    const { unmount } = renderViewer(<MessageViewer message={detail()} onSpam={onSpam} />);

    await user.click(screen.getByRole('button', { name: 'moreActions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'toSpam' }));
    expect(onSpam).toHaveBeenCalledOnce();
    unmount();

    renderViewer(<MessageViewer message={detail()} isSpam onNotSpam={onNotSpam} />);
    await user.click(screen.getByRole('button', { name: 'moreActions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'notSpam' }));
    expect(onNotSpam).toHaveBeenCalledOnce();
  });

  it('encodes the message id in message-scoped requests', async () => {
    const message = detail({ id: 'msg/1' });
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }));
    vi.stubGlobal('fetch', fetchMock);

    renderViewer(<MessageViewer message={message} />);
    fireEvent.click(screen.getByRole('button', { name: 'addToFavorites' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/mail/messages/msg%2F1/flags',
        expect.objectContaining({ method: 'POST' })
      );
    });
  });

  it('uses a submenu for labels in the overflow menu', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).endsWith('/api/mail/labels')) {
          return {
            ok: true,
            status: 200,
            json: async () => [
              { id: 'label-1', name: 'Work', color: '#112233', createdAt: new Date(), updatedAt: new Date() },
            ],
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      })
    );

    renderViewer(<MessageViewer message={detail()} />);
    await user.click(screen.getByRole('button', { name: 'moreActions' }));

    const trigger = await screen.findByRole('menuitem', { name: 'labels' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
  });

  it('does not request delivery tracking or render an empty footer separator', async () => {
    const fetchMock = vi.fn(async (_url: string) => ({ ok: true, status: 200, json: async () => [] }));
    vi.stubGlobal('fetch', fetchMock);

    const { container } = renderViewer(
      <MessageViewer message={detail()} showReplyActions={false} />
    );

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/mail/labels')).toBe(true);
    });
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/api/mail/delivery'))
    ).toBe(false);
    expect(container.querySelector('.border-t')).toBeNull();
  });

  it('re-renders the message frame when the document switches to dark mode', async () => {
    renderViewer(<MessageViewer message={detail()} />);

    const frame = screen.getByTitle('contentFrame');
    expect(frame.getAttribute('srcdoc')).toContain('#f4f7fb');
    expect(frame.getAttribute('srcdoc')).not.toContain('hsl(220, 24%, 12%)');

    act(() => {
      document.documentElement.classList.add('dark');
    });

    await waitFor(() => {
      expect(frame.getAttribute('srcdoc')).toContain('hsl(220, 24%, 12%)');
    });
  });
});
