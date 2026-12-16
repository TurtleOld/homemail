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

interface TranslateStatusFixture {
  enabled: boolean;
  provider: 'disabled' | 'google' | 'libretranslate';
  external: boolean;
  languages?: string[];
}

const LIBRETRANSLATE_STATUS: TranslateStatusFixture = {
  enabled: true,
  provider: 'libretranslate',
  external: false,
  languages: ['ru', 'en'],
};

interface TranslateApiOptions {
  status?: TranslateStatusFixture;
  translate?: (body: {
    text: string;
    targetLang: string;
    sourceLang?: string;
    provider?: string;
  }) => unknown;
}

// mock at fetch: the component only talks to /api/translate, so the fixture
// answers both the status GET and the translation POST with their real shapes.
function mockTranslateApi({
  status = LIBRETRANSLATE_STATUS,
  translate = (body) => `translated:${body.text}`,
}: TranslateApiOptions = {}) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (!init || init.method === 'GET') {
      return jsonResponse(status);
    }
    const body = JSON.parse(String(init.body)) as {
      text: string;
      targetLang: string;
      sourceLang?: string;
      provider?: string;
    };
    return jsonResponse({ translatedText: translate(body) });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function translationCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(
    (call) => (call[1] as RequestInit | undefined)?.method === 'POST'
  );
}

describe('MessageTranslator', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('translates the text of an HTML email and shows the translation immediately', async () => {
    const fetchMock = mockTranslateApi();

    renderTranslator({
      originalText: '',
      originalHtml: '<p>Hello <strong>world</strong></p>',
    });

    const translateButton = await screen.findByRole('button', { name: /Перевести/ });
    expect(screen.queryByText(/внешний сервис/)).toBeNull();
    fireEvent.click(translateButton);

    await waitFor(() => {
      expect(screen.getByText('translated:Hello world')).toBeInTheDocument();
    });

    const postCall = translationCalls(fetchMock)[0];
    const requestBody = JSON.parse(String((postCall?.[1] as RequestInit).body)) as {
      text: string;
      provider?: string;
    };
    expect(requestBody.text).toBe('Hello world');
    expect(requestBody.provider).toBe('libretranslate');
    expect(screen.getByText('Перевод')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Показать оригинал' })).toBeInTheDocument();
  });

  it('never renders email HTML classes in the application DOM', async () => {
    mockTranslateApi({ translate: () => 'Переведённый текст' });

    const { container } = renderTranslator({
      originalText: 'Overlay',
      originalHtml: '<div class="fixed inset-0 z-50 bg-black/50">Overlay</div>',
    });

    expect(container.querySelector('.fixed, .inset-0, .z-50')).toBeNull();

    const translateButton = await screen.findByRole('button', { name: /Перевести/ });
    fireEvent.click(translateButton);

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
    const fetchMock = mockTranslateApi({
      translate: (body) => `[${body.text.slice(0, 5)}]`,
    });

    renderTranslator({ originalText: 'alpha '.repeat(1200) });

    const translateButton = await screen.findByRole('button', { name: /Перевести/ });
    fireEvent.click(translateButton);

    await waitFor(() => {
      expect(translationCalls(fetchMock).length).toBeGreaterThan(1);
    });

    for (const call of translationCalls(fetchMock)) {
      const body = JSON.parse(String((call[1] as RequestInit).body)) as { text: string };
      expect(body.text.length).toBeLessThanOrEqual(5000);
    }

    await waitFor(() => {
      expect(screen.getByText(/\[alpha\]/)).toBeInTheDocument();
    });
  });

  it('hides the translate action and explains that translation is unavailable when disabled', async () => {
    const fetchMock = mockTranslateApi({
      status: { enabled: false, provider: 'disabled', external: false },
    });

    renderTranslator({ originalText: 'hello' });

    expect(await screen.findByText('Переводчик не настроен')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Перевести/ })).toBeNull();
    expect(translationCalls(fetchMock)).toHaveLength(0);
  });

  it('warns before sending text to the external Google provider', async () => {
    const fetchMock = mockTranslateApi({
      status: { enabled: true, provider: 'google', external: true, languages: ['ru', 'en'] },
    });

    renderTranslator({ originalText: 'hello' });

    expect(
      await screen.findByText('Текст письма будет отправлен во внешний сервис Google Translate.')
    ).toBeInTheDocument();
    expect(translationCalls(fetchMock)).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: /Перевести/ }));
    await waitFor(() => {
      expect(translationCalls(fetchMock)).toHaveLength(1);
    });
    const requestBody = JSON.parse(
      String((translationCalls(fetchMock)[0]?.[1] as RequestInit).body)
    ) as { provider?: string };
    expect(requestBody.provider).toBe('google');
  });

  it('offers only the languages loaded on the LibreTranslate instance', async () => {
    mockTranslateApi({
      status: {
        enabled: true,
        provider: 'libretranslate',
        external: false,
        languages: ['en', 'ru'],
      },
    });

    renderTranslator({ originalText: 'hello' });

    await screen.findByRole('button', { name: /Перевести/ });
    const options = screen.getAllByRole('option');
    expect(options.map((option) => option.getAttribute('value'))).toEqual(['en', 'ru']);
    expect(options.map((option) => option.textContent)).toEqual(['English', 'Русский']);
  });

  it('selects a loaded target language when the default is unavailable', async () => {
    const fetchMock = mockTranslateApi({
      status: {
        enabled: true,
        provider: 'libretranslate',
        external: false,
        languages: ['en'],
      },
    });

    renderTranslator({ originalText: 'hello' });

    const translateButton = await screen.findByRole('button', { name: /Перевести/ });
    expect(screen.getByRole('combobox')).toHaveValue('en');

    fireEvent.click(translateButton);
    await waitFor(() => {
      expect(translationCalls(fetchMock)).toHaveLength(1);
    });
    const requestBody = JSON.parse(
      String((translationCalls(fetchMock)[0]?.[1] as RequestInit).body)
    ) as { targetLang?: string };
    expect(requestBody.targetLang).toBe('en');
  });

  it('shows a temporary outage and retries when LibreTranslate languages are unavailable', async () => {
    let statusCalls = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!init || init.method === 'GET') {
        statusCalls += 1;
        return jsonResponse({
          enabled: true,
          provider: 'libretranslate',
          external: false,
          languages: statusCalls === 1 ? [] : ['en', 'ru'],
        });
      }
      return jsonResponse({ translatedText: 'translated' });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderTranslator({ originalText: 'hello' });

    expect(await screen.findByText('Переводчик временно недоступен')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Перевести/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));

    expect(await screen.findByRole('button', { name: /Перевести/ })).toBeInTheDocument();
    expect(statusCalls).toBe(2);
    expect(screen.getAllByRole('option').map((option) => option.getAttribute('value'))).toEqual(
      ['en', 'ru']
    );
  });

  it('reports translation as unavailable when the status request fails', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => LIBRETRANSLATE_STATUS,
    }));
    vi.stubGlobal('fetch', fetchMock);

    renderTranslator({ originalText: 'hello' });

    expect(await screen.findByText('Переводчик не настроен')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Перевести/ })).toBeNull();
    expect(translationCalls(fetchMock)).toHaveLength(0);
  });
});
