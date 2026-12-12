import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ redirect: null as string | null }));

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () =>
    new URLSearchParams(mocks.redirect === null ? {} : { redirect: mocks.redirect }),
}));

import LoginPage from '../page';

describe('login page', () => {
  let assignedHref: { href: string };
  let originalLocation: Location;

  beforeEach(() => {
    mocks.redirect = null;
    originalLocation = window.location;
    assignedHref = { href: '' };
    // jsdom marks window.location unforgeable, so navigation can only be
    // observed by replacing the object for the duration of the test.
    delete (window as unknown as Record<string, unknown>).location;
    (window as unknown as Record<string, unknown>).location = assignedHref;
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).location;
    (window as unknown as Record<string, unknown>).location = originalLocation;
  });

  /** Clicks the sign-in button. */
  function signIn(): void {
    fireEvent.click(screen.getByRole('button', { name: /signInOAuth/ }));
  }

  it('offers OAuth sign-in only', () => {
    render(<LoginPage />);

    expect(screen.getByRole('button', { name: /signInOAuth/ })).toBeInTheDocument();
    expect(screen.queryByLabelText('email')).toBeNull();
    expect(screen.queryByLabelText('password')).toBeNull();
    expect(document.querySelector('form')).toBeNull();
  });

  it('starts the authorization flow at the OAuth endpoint', () => {
    render(<LoginPage />);
    signIn();

    expect(assignedHref.href).toBe('/api/auth/oauth/authorize');
  });

  it('carries the page the user was sent away from', () => {
    mocks.redirect = '/ru/settings?tab=account';
    render(<LoginPage />);
    signIn();

    expect(assignedHref.href).toBe(
      '/api/auth/oauth/authorize?redirect=%2Fru%2Fsettings%3Ftab%3Daccount'
    );
  });

  it('ignores an absolute destination', () => {
    mocks.redirect = 'https://evil.test/phish';
    render(<LoginPage />);
    signIn();

    expect(assignedHref.href).toBe('/api/auth/oauth/authorize');
  });

  it('ignores a protocol-relative destination', () => {
    mocks.redirect = '//evil.test/phish';
    render(<LoginPage />);
    signIn();

    expect(assignedHref.href).toBe('/api/auth/oauth/authorize');
  });
});
