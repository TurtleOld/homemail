import fs from 'node:fs/promises';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-logout-test-${process.pid}-${Date.now()}`;
  process.env.DATA_DIR = dataDir;
  process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';

  return {
    dataDir,
    currentSessionId: '',
    getSession: vi.fn(),
    deleteSession: vi.fn(),
    revokeToken: vi.fn().mockResolvedValue(undefined),
    getToken: vi.fn(),
    deleteTokenIfMatches: vi.fn().mockResolvedValue(true),
    withAccountTokenLock: vi.fn(),
  };
});

vi.mock('@/lib/session', () => ({
  getSession: mocks.getSession,
  deleteSession: mocks.deleteSession,
}));

vi.mock('@/lib/oauth-jmap-client', () => ({
  OAuthJMAPClient: class {
    revokeToken = mocks.revokeToken;
  },
}));

vi.mock('@/lib/oauth-token-store', () => ({
  withAccountTokenLock: mocks.withAccountTokenLock,
  OAuthTokenStore: class {
    getToken = mocks.getToken;
    deleteTokenIfMatches = mocks.deleteTokenIfMatches;
  },
}));

import { POST } from '@/app/api/auth/logout/route';

// A same-origin sign-out as the browser sends it: without a matching origin the
// route refuses to act at all.
function logoutRequest(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest('https://mail.example.test/api/auth/logout', {
    method: 'POST',
    headers: {
      origin: 'https://mail.example.test',
      'x-forwarded-host': 'mail.example.test',
      'x-forwarded-proto': 'https',
      ...headers,
    },
  });
}

const ACCOUNT_ID = 'user@example.test';
const HOUR = 60 * 60 * 1000;

function storedSession(sessionId: string) {
  return {
    sessionId,
    accountId: ACCOUNT_ID,
    email: ACCOUNT_ID,
    expiresAt: Date.now() + HOUR,
    cookieValue: `cookie-${sessionId}`,
  };
}

function sessionData(sessionId: string) {
  mocks.currentSessionId = sessionId;
  return {
    sessionId,
    accountId: ACCOUNT_ID,
    email: ACCOUNT_ID,
    expiresAt: Date.now() + HOUR,
    createdAt: Date.now(),
  };
}

async function seedSessions(sessions: Record<string, ReturnType<typeof storedSession>>): Promise<void> {
  const { runStorageWrite } = await import('@/lib/database');
  const { saveSession } = await import('@/lib/storage');
  await runStorageWrite((db) => {
    db.prepare('DELETE FROM sessions').run();
  });
  for (const session of Object.values(sessions)) {
    await saveSession(session);
  }
}

async function readStoredSessions(): Promise<Record<string, unknown>> {
  const { loadSessions } = await import('@/lib/storage');
  return Object.fromEntries(await loadSessions());
}

describe('POST /api/auth/logout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentSessionId = '';
    // Revocation needs an authorization server to talk to: the route resolves
    // it from the same environment sign-in and callback use.
    process.env.STALWART_PUBLIC_URL = 'https://mail.example.test';
    delete process.env.STALWART_BASE_URL;
    delete process.env.OAUTH_DISCOVERY_URL;
    mocks.withAccountTokenLock.mockImplementation(
      async (_accountId: string, fn: () => Promise<unknown>) => fn()
    );
    // The real lib/session.deleteSession clears the cookie and removes the
    // stored record; only the storage side is observable here.
    mocks.deleteSession.mockImplementation(async () => {
      const { deleteSession } = await import('@/lib/storage');
      await deleteSession(mocks.currentSessionId);
    });
    mocks.getToken.mockResolvedValue({
      accountId: ACCOUNT_ID,
      accessToken: 'access-1',
      tokenType: 'Bearer',
      issuedAt: Date.now(),
    });
  });

  afterAll(async () => {
    await fs.rm(mocks.dataDir, { recursive: true, force: true });
  });

  it('keeps the shared OAuth token until the last session of the account logs out', async () => {
    await seedSessions({
      sess_first: storedSession('sess_first'),
      sess_second: storedSession('sess_second'),
    });

    mocks.getSession.mockResolvedValueOnce(sessionData('sess_first'));
    const firstResponse = await POST(logoutRequest());

    expect(firstResponse.status).toBe(200);
    // The second device still holds a session, so the account token must survive.
    expect(mocks.revokeToken).not.toHaveBeenCalled();
    expect(mocks.deleteTokenIfMatches).not.toHaveBeenCalled();
    expect(Object.keys(await readStoredSessions())).toEqual(['sess_second']);
    mocks.getSession.mockResolvedValueOnce(sessionData('sess_second'));
    const secondResponse = await POST(logoutRequest());

    expect(secondResponse.status).toBe(200);
    expect(mocks.revokeToken).toHaveBeenCalledOnce();
    expect(mocks.deleteTokenIfMatches).toHaveBeenCalledOnce();
    // The deletion is pinned to the record this logout revoked, so a sign-in
    // that lands during the request keeps its fresh token.
    expect(mocks.deleteTokenIfMatches).toHaveBeenCalledWith(
      ACCOUNT_ID,
      expect.objectContaining({ accessToken: 'access-1' })
    );
    // The check, the read and the deletion run under the lock shared with
    // token refresh, so a refresh cannot store the token again afterwards.
    expect(mocks.withAccountTokenLock).toHaveBeenCalledWith(ACCOUNT_ID, expect.any(Function));
    expect(await readStoredSessions()).toEqual({});
  });

  it('skips revocation when no token is stored', async () => {
    await seedSessions({ sess_only: storedSession('sess_only') });
    mocks.getSession.mockResolvedValueOnce(sessionData('sess_only'));
    mocks.getToken.mockResolvedValue(null);

    const response = await POST(logoutRequest());

    expect(response.status).toBe(200);
    expect(mocks.revokeToken).not.toHaveBeenCalled();
    expect(mocks.deleteTokenIfMatches).toHaveBeenCalledWith(ACCOUNT_ID, null);
  });

  it('keeps the session when the account lock cannot be taken', async () => {
    await seedSessions({ sess_only: storedSession('sess_only') });
    mocks.getSession.mockResolvedValueOnce(sessionData('sess_only'));
    mocks.withAccountTokenLock.mockRejectedValueOnce(new Error('storage lock timeout'));

    const response = await POST(logoutRequest());

    // A sign-out that could not be serialized deletes nothing, so the user can
    // retry instead of being half signed out.
    expect(response.status).toBe(503);
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    expect(Object.keys(await readStoredSessions())).toEqual(['sess_only']);
    expect(mocks.deleteTokenIfMatches).not.toHaveBeenCalled();
  });

  it('does nothing when the account lease is lost before sign-out work starts', async () => {
    await seedSessions({ sess_only: storedSession('sess_only') });
    mocks.getSession.mockResolvedValueOnce(sessionData('sess_only'));
    const leaseLost = Object.assign(new Error('lease lost'), { code: 'STORAGE_LEASE_LOST' });
    const assertHeld = vi.fn().mockRejectedValue(leaseLost);
    mocks.withAccountTokenLock.mockImplementationOnce(
      async (_accountId: string, fn: (lease: unknown) => Promise<unknown>) =>
        fn({ key: 'oauth-refresh', owner: 'test', assertHeld }),
    );

    const response = await POST(logoutRequest());

    expect(response.status).toBe(503);
    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(mocks.revokeToken).not.toHaveBeenCalled();
    expect(mocks.deleteTokenIfMatches).not.toHaveBeenCalled();
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    expect(Object.keys(await readStoredSessions())).toEqual(['sess_only']);
  });

  it('keeps the session and token when the lease is lost before token cleanup', async () => {
    await seedSessions({ sess_only: storedSession('sess_only') });
    mocks.getSession.mockResolvedValueOnce(sessionData('sess_only'));
    const leaseLost = Object.assign(new Error('lease lost'), { code: 'STORAGE_LEASE_LOST' });
    const assertHeld = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(leaseLost);
    mocks.withAccountTokenLock.mockImplementationOnce(
      async (_accountId: string, fn: (lease: unknown) => Promise<unknown>) =>
        fn({ key: 'oauth-refresh', owner: 'test', assertHeld }),
    );

    const response = await POST(logoutRequest());

    expect(response.status).toBe(503);
    expect(mocks.revokeToken).toHaveBeenCalledOnce();
    expect(mocks.deleteTokenIfMatches).not.toHaveBeenCalled();
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    expect(Object.keys(await readStoredSessions())).toEqual(['sess_only']);
  });

  it('drops the token when the other session expired after the cache was loaded', async () => {
    const now = Date.now();
    await seedSessions({
      sess_current: { ...storedSession('sess_current'), expiresAt: now + 10 * HOUR },
      sess_other: { ...storedSession('sess_other'), expiresAt: now + HOUR },
    });

    // Both sessions are live when the cache is filled.
    const { loadSessions } = await import('@/lib/storage');
    await expect(loadSessions()).resolves.toHaveProperty('size', 2);

    mocks.getSession.mockResolvedValueOnce(sessionData('sess_current'));

    vi.useFakeTimers();
    try {
      // The second device's session expires while the file stays unchanged, so
      // the cache still lists it; it must not keep the account token alive.
      vi.setSystemTime(now + 2 * HOUR);

      const response = await POST(logoutRequest());

      expect(response.status).toBe(200);
      expect(mocks.revokeToken).toHaveBeenCalledOnce();
      expect(mocks.deleteTokenIfMatches).toHaveBeenCalledWith(
        ACCOUNT_ID,
        expect.objectContaining({ accessToken: 'access-1' })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips revocation when another sign-out already removed the session', async () => {
    // The cookie outlived its stored record, as after a repeated sign-out.
    await seedSessions({});
    mocks.getSession.mockResolvedValueOnce(sessionData('sess_gone'));

    const response = await POST(logoutRequest());

    expect(response.status).toBe(200);
    // Another device's token must not be revoked on behalf of a record that is
    // already gone; only the cookie is cleared.
    expect(mocks.revokeToken).not.toHaveBeenCalled();
    expect(mocks.deleteTokenIfMatches).not.toHaveBeenCalled();
    expect(mocks.deleteSession).toHaveBeenCalled();
  });

  it('keeps the session when the token cleanup fails before it', async () => {
    await seedSessions({ sess_only: storedSession('sess_only') });
    mocks.getSession.mockResolvedValueOnce(sessionData('sess_only'));
    mocks.deleteTokenIfMatches.mockRejectedValueOnce(new Error('token store unavailable'));

    const response = await POST(logoutRequest());

    // The session is removed last, so a failure before it leaves the record in
    // place and the sign-out can simply be retried.
    expect(response.status).toBe(503);
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    expect(Object.keys(await readStoredSessions())).toEqual(['sess_only']);
  });

  it('rejects a sign-out requested from another site', async () => {
    const response = await POST(
      logoutRequest({ origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' })
    );

    // /api/auth/* is exempt from the CSRF middleware, so the route itself has to
    // refuse a request another site could have triggered.
    expect(response.status).toBe(403);
    expect(mocks.getSession).not.toHaveBeenCalled();
    expect(mocks.deleteSession).not.toHaveBeenCalled();
  });
});
