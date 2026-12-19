import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  deleteSession: vi.fn(),
  getAccount: vi.fn(),
  deleteTokenIfMatches: vi.fn(),
  withAccountTokenLock: vi.fn(),
}));

vi.mock('@/lib/session', () => ({
  getSession: mocks.getSession,
  deleteSession: mocks.deleteSession,
}));

vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: () => ({ getAccount: mocks.getAccount }),
}));

vi.mock('@/lib/oauth-token-store', () => ({
  withAccountTokenLock: mocks.withAccountTokenLock,
  OAuthTokenStore: class {
    getToken = vi.fn().mockResolvedValue(null);
    deleteTokenIfMatches = mocks.deleteTokenIfMatches;
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET } from '@/app/api/auth/me/route';

describe('GET /api/auth/me cleanup failure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({
      sessionId: 'sess-1',
      accountId: 'user@example.test',
      email: 'user@example.test',
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    });
    mocks.deleteTokenIfMatches.mockResolvedValue(true);
  });

  it('returns retryable 503 instead of 401 when the lock cannot be acquired', async () => {
    const { OAuthReauthorizationRequiredError } = await import('@/lib/oauth-errors');
    mocks.getAccount.mockRejectedValue(new OAuthReauthorizationRequiredError('revoked grant'));
    mocks.withAccountTokenLock.mockRejectedValue(
      Object.assign(new Error('storage lock timeout'), { code: 'STORAGE_LOCK_TIMEOUT' }),
    );

    const response = await GET();
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(503);
    expect(body.retryable).toBe(true);
    expect(body).not.toHaveProperty('requiresOAuth');
    expect(mocks.deleteTokenIfMatches).not.toHaveBeenCalled();
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });

  it('returns retryable 503 when token cleanup fails under the lease', async () => {
    const { OAuthReauthorizationRequiredError } = await import('@/lib/oauth-errors');
    mocks.getAccount.mockRejectedValue(new OAuthReauthorizationRequiredError('revoked grant'));
    mocks.deleteTokenIfMatches.mockRejectedValue(new Error('token store unavailable'));
    mocks.withAccountTokenLock.mockImplementation(
      async (_accountId: string, fn: (lease?: unknown) => Promise<unknown>) => fn(),
    );

    const response = await GET();
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(503);
    expect(body.retryable).toBe(true);
    expect(body).not.toHaveProperty('requiresOAuth');
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });
});
