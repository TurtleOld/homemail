import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Providers } from '@/app/providers';
import { AccessibilitySettings } from '../accessibility-settings';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/csrf-client', () => ({
  installCsrfFetch: vi.fn(),
}));

vi.mock('@/components/product-shell/route-aware-shell', () => ({
  RouteAwareShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/performance-reporter', () => ({
  PerformanceReporter: () => null,
}));

vi.mock('@/components/pwa-install-prompt', () => ({
  PWAInstallPrompt: () => null,
}));

vi.mock('@/components/ui/toast', () => ({
  Toaster: () => null,
}));

vi.mock('@/components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

function settingsResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as unknown as Response;
}

describe('accessibility preferences', () => {
  beforeEach(() => {
    const root = document.documentElement;
    root.style.removeProperty('--font-size-base');
    root.classList.remove('high-contrast', 'reduced-motion', 'dark');
    root.removeAttribute('role');
    root.removeAttribute('aria-live');
    root.removeAttribute('data-theme');
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('restores saved accessibility preferences when the application starts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        settingsResponse({
          theme: 'light',
          accessibility: {
            fontSize: 20,
            highContrast: true,
            reducedMotion: true,
            screenReaderMode: true,
          },
        })
      )
    );

    render(
      <Providers>
        <div>content</div>
      </Providers>
    );

    const root = document.documentElement;
    await waitFor(() => {
      expect(root.style.getPropertyValue('--font-size-base')).toBe('20px');
    });
    expect(root.classList.contains('high-contrast')).toBe(true);
    expect(root.classList.contains('reduced-motion')).toBe(true);
    expect(root.hasAttribute('role')).toBe(false);
    expect(root.hasAttribute('aria-live')).toBe(false);
  });

  it('applies and saves the accessibility form without marking html as an application', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return settingsResponse(JSON.parse(String(init.body)));
      }
      return settingsResponse({
        accessibility: {
          fontSize: 18,
          highContrast: true,
          reducedMotion: true,
          screenReaderMode: true,
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AccessibilitySettings />
      </QueryClientProvider>
    );

    const root = document.documentElement;
    await waitFor(() => {
      expect(root.style.getPropertyValue('--font-size-base')).toBe('18px');
    });
    expect(root.classList.contains('high-contrast')).toBe(true);
    expect(root.hasAttribute('role')).toBe(false);
    expect(root.hasAttribute('aria-live')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
      expect(post).toBeTruthy();
      const body = JSON.parse(String(post![1]?.body)) as {
        accessibility: Record<string, unknown>;
      };
      expect(body.accessibility).toEqual({
        fontSize: 18,
        highContrast: true,
        reducedMotion: true,
        screenReaderMode: true,
      });
    });
  });

  it('removes the dead screen reader checkbox and rolls back an unsaved preview on unmount', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        settingsResponse({
          accessibility: {
            fontSize: 18,
            highContrast: false,
            reducedMotion: false,
            screenReaderMode: true,
          },
        })
      )
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <AccessibilitySettings />
      </QueryClientProvider>
    );

    const root = document.documentElement;
    await waitFor(() => expect(root.style.getPropertyValue('--font-size-base')).toBe('18px'));
    expect(screen.queryByLabelText('screenReader')).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('slider'), { target: { value: '22' } });
    expect(root.style.getPropertyValue('--font-size-base')).toBe('22px');

    unmount();
    expect(root.style.getPropertyValue('--font-size-base')).toBe('18px');
  });
});
