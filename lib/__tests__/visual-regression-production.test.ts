/**
 * Visual-regression fixtures are development-only routes.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('next-intl/middleware', () => ({ default: () => () => undefined }));

import { middleware } from '@/middleware';

function pageRequest(path: string) {
  return new NextRequest(`https://mail.example.test${path}`);
}

describe('visual-regression fixtures', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    '/en/visual-regression/foundation',
    '/ru/visual-regression/mail/list',
    '/en/visual-regression/settings/statistics',
  ])('returns 404 for %s in production', async (path) => {
    vi.stubEnv('NODE_ENV', 'production');

    const response = await middleware(pageRequest(path));

    expect(response.status).toBe(404);
  });

  it('keeps fixtures reachable outside production', async () => {
    vi.stubEnv('NODE_ENV', 'test');

    const response = await middleware(pageRequest('/en/visual-regression/foundation'));

    expect(response?.status ?? 200).not.toBe(404);
  });
});
