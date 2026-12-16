import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { GET } from '@/app/api/auth/oauth/callback/route';

function callbackRequest(): NextRequest {
  return new NextRequest(
    'https://mail.example.test/api/auth/oauth/callback?code=code-1&state=state-1'
  );
}

describe('GET /api/auth/oauth/callback rate limit', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 19, resetAt: 0 });
  });

  it('refuses a callback over the callback limit before touching the state', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const request = callbackRequest();

    const response = await GET(request);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('unknown', 'oauth_callback', request);
  });
});
