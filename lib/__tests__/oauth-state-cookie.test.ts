import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const jar = vi.hoisted(() => ({
  values: new Map<string, string>(),
  options: new Map<string, Record<string, unknown>>(),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = jar.values.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      if (value === '') {
        jar.values.delete(name);
      } else {
        jar.values.set(name, value);
      }
      jar.options.set(name, options);
    },
    delete: (name: string) => {
      jar.values.delete(name);
    },
  }),
}));

import {
  clearOAuthStateCookie,
  getOAuthStateCookie,
  getOAuthStateCookieName,
  isOAuthStateCookieMatch,
  setOAuthStateCookie,
} from '../oauth-state-cookie';

describe('OAuth state cookie', () => {
  const originalUseHttps = process.env.USE_HTTPS;

  beforeEach(() => {
    jar.values.clear();
    jar.options.clear();
    delete process.env.USE_HTTPS;
  });

  afterEach(() => {
    if (originalUseHttps === undefined) {
      delete process.env.USE_HTTPS;
    } else {
      process.env.USE_HTTPS = originalUseHttps;
    }
  });

  it('stores the state in an httpOnly, same-site cookie', async () => {
    await setOAuthStateCookie('state-abc');

    expect(jar.values.get('oauth_state')).toBe('state-abc');
    expect(jar.options.get('oauth_state')).toMatchObject({
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
    });
    expect(jar.options.get('oauth_state')).not.toHaveProperty('domain');
  });

  it('uses the __Host- prefix over HTTPS', async () => {
    process.env.USE_HTTPS = 'true';

    expect(getOAuthStateCookieName()).toBe('__Host-oauth_state');

    await setOAuthStateCookie('state-abc');

    expect(jar.values.get('__Host-oauth_state')).toBe('state-abc');
    // The prefix is only valid together with Secure and without a Domain.
    expect(jar.options.get('__Host-oauth_state')).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
    });
  });

  it('uses the plain name on plain HTTP, where the prefix is rejected', async () => {
    expect(getOAuthStateCookieName()).toBe('oauth_state');

    await setOAuthStateCookie('state-abc');

    expect(jar.options.get('oauth_state')).toMatchObject({ secure: false });
  });

  it('reads the state without consuming it', async () => {
    await setOAuthStateCookie('state-abc');

    expect(await getOAuthStateCookie()).toBe('state-abc');
    expect(await getOAuthStateCookie()).toBe('state-abc');
  });

  it('clears the state when asked', async () => {
    await setOAuthStateCookie('state-abc');

    await clearOAuthStateCookie();

    expect(jar.values.has('oauth_state')).toBe(false);
    expect(await getOAuthStateCookie()).toBeUndefined();
  });

  it('clears the prefixed cookie over HTTPS', async () => {
    process.env.USE_HTTPS = 'true';
    await setOAuthStateCookie('state-abc');

    await clearOAuthStateCookie();

    expect(jar.values.has('__Host-oauth_state')).toBe(false);
    // A __Host- cookie is only matched by a write that keeps Secure and Path=/.
    expect(jar.options.get('__Host-oauth_state')).toMatchObject({ secure: true, path: '/' });
  });

  it('matches only an identical state', () => {
    expect(isOAuthStateCookieMatch('state-abc', 'state-abc')).toBe(true);
    expect(isOAuthStateCookieMatch('state-abd', 'state-abc')).toBe(false);
    expect(isOAuthStateCookieMatch('state-abc-longer', 'state-abc')).toBe(false);
    expect(isOAuthStateCookieMatch(undefined, 'state-abc')).toBe(false);
    expect(isOAuthStateCookieMatch('', 'state-abc')).toBe(false);
  });
});
