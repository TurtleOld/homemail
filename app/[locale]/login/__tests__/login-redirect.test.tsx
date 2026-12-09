import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  redirect: null as string | null,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }),
  useSearchParams: () =>
    new URLSearchParams(mocks.redirect === null ? {} : { redirect: mocks.redirect }),
  useParams: () => ({ locale: 'ru' }),
}));

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

import LoginPage from '../page';

async function submitPasswordLogin(): Promise<void> {
  const email = await screen.findByLabelText('email');
  const password = screen.getByLabelText('password');

  fireEvent.change(email, { target: { value: 'user@example.test' } });
  fireEvent.change(password, { target: { value: 'secret' } });
  fireEvent.submit(email.closest('form') as HTMLFormElement);

  await waitFor(() => expect(mocks.push).toHaveBeenCalled());
}

describe('login page redirect target', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mocks.push.mockClear();
    mocks.refresh.mockClear();
    mocks.redirect = null;
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/config') {
        return { ok: true, json: async () => ({ authMode: 'basic', passwordLoginEnabled: true }) };
      }
      return { ok: true, json: async () => ({ success: true }) };
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('follows a relative redirect after sign-in', async () => {
    mocks.redirect = '/ru/settings?tab=account';

    render(<LoginPage />);
    await submitPasswordLogin();

    expect(mocks.push).toHaveBeenCalledWith('/ru/settings?tab=account');
  });

  it('ignores an absolute redirect', async () => {
    mocks.redirect = 'https://evil.test/phish';

    render(<LoginPage />);
    await submitPasswordLogin();

    expect(mocks.push).toHaveBeenCalledWith('/ru/mail');
  });

  it('ignores a protocol-relative redirect', async () => {
    mocks.redirect = '//evil.test/phish';

    render(<LoginPage />);
    await submitPasswordLogin();

    expect(mocks.push).toHaveBeenCalledWith('/ru/mail');
  });

  it('falls back to the inbox without a redirect parameter', async () => {
    render(<LoginPage />);
    await submitPasswordLogin();

    expect(mocks.push).toHaveBeenCalledWith('/ru/mail');
  });
});
