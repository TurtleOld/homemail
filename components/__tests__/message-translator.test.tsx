import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/messages/ru.json';
import type { ReactNode } from 'react';
import { MessageTranslator } from '@/components/message-translator';

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

function renderTranslator(props: { originalText: string; originalHtml?: string }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const wrapper = ({ children }: { children: ReactNode }) => (
    <NextIntlClientProvider locale="ru" messages={messages}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </NextIntlClientProvider>
  );

  return render(<MessageTranslator {...props} />, { wrapper });
}

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as unknown as Response;
}

describe('MessageTranslator', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('translates the text of an HTML email and shows the translation immediately', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { text: string };
      return jsonResponse({ translatedText: `translated:${body.text}` });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderTranslator({
      originalText: '',
      originalHtml: '<p>Hello <strong>world</strong></p>',
    });

    fireEvent.click(screen.getByRole('button', { name: /Перевести/ }));

    await waitFor(() => {
      expect(screen.getByText('translated:Hello world')).toBeInTheDocument();
    });

    const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      text: string;
    };
    expect(requestBody.text).toBe('Hello world');
    expect(screen.getByText('Перевод')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Показать оригинал' })).toBeInTheDocument();
  });

  it('never renders email HTML classes in the application DOM', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ translatedText: 'Переведённый текст' })),
    );

    const { container } = renderTranslator({
      originalText: 'Overlay',
      originalHtml: '<div class="fixed inset-0 z-50 bg-black/50">Overlay</div>',
    });

    expect(container.querySelector('.fixed, .inset-0, .z-50')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Перевести/ }));

    await waitFor(() => {
      expect(screen.getByText('Переведённый текст')).toBeInTheDocument();
    });

    expect(container.querySelector('.fixed, .inset-0, .z-50')).toBeNull();
    expect(container.innerHTML).not.toContain('class="fixed');

    fireEvent.click(screen.getByRole('button', { name: 'Показать оригинал' }));

    expect(screen.getByText('Overlay')).toBeInTheDocument();
    expect(screen.getByText('Оригинал')).toBeInTheDocument();
    expect(container.querySelector('.fixed, .inset-0, .z-50')).toBeNull();
    expect(container.innerHTML).not.toContain('class="fixed');
  });

  it('splits text longer than the API limit into bounded translation requests', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { text: string };
      return jsonResponse({ translatedText: `[${body.text.slice(0, 5)}]` });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderTranslator({ originalText: 'alpha '.repeat(1200) });

    fireEvent.click(screen.getByRole('button', { name: /Перевести/ }));

    await waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    });

    for (const call of fetchMock.mock.calls) {
      const body = JSON.parse(String(call[1]?.body)) as { text: string };
      expect(body.text.length).toBeLessThanOrEqual(5000);
    }

    await waitFor(() => {
      expect(screen.getByText(/\[alpha\]/)).toBeInTheDocument();
    });
  });
});
