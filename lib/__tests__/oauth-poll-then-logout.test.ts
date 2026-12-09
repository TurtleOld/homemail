import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { NextRequest } from 'next/server';

const ACCOUNT_ID = 'account-1';
const HOUR = 60 * 60 * 1000;

const mocks = vi.hoisted(() => {
  // Must be set before any module (in particular lib/storage) is imported,
  // because DATA_DIR is resolved at import time.
  // No imports available in vi.hoisted, so the path is assembled by hand.
  const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-poll-logout-test-${process.pid}-${Date.now()}`;
  process.env.DATA_DIR = dataDir;
  process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OAUTH_DISCOVERY_URL = 'https://idp.example.test/.well-known/oauth-authorization-server';
  process.env.OAUTH_CLIENT_ID = 'client-1';

  return {
    dataDir,
    currentSessionId: '',
    onDeleteSession: null as null | (() => void),
    getSession: vi.fn(),
    deleteSession: vi.fn(),
    getJmapSession: vi.fn(),
    revokeToken: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('@/lib/csrf', () => ({ validateOrigin: () => true }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ allowed: true }) }));
vi.mock('@/lib/client-ip', () => ({ getClientIp: () => '127.0.0.1' }));
vi.mock('@/lib/security-logger', () => ({ SecurityLogger: {} }));
vi.mock('@/lib/oauth-device-flow', () => ({
  DeviceFlowClient: class {
    pollForToken = async () => ({
      success: true,
      token: {
        access_token: 'polled-access-token',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'polled-refresh-token',
      },
    });
  },
}));
vi.mock('@/providers/stalwart-jmap/jmap-client', () => ({
  JMAPClient: class {
    getSession = mocks.getJmapSession;
  },
}));
vi.mock('@/lib/oauth-jmap-client', () => ({
  OAuthJMAPClient: class {
    getJMAPClient = async () => ({
      getSession: async () => ({
        primaryAccounts: { mail: ACCOUNT_ID },
        accounts: { [ACCOUNT_ID]: { id: ACCOUNT_ID, name: 'user@example.test' } },
      }),
    });
    revokeToken = mocks.revokeToken;
  },
}));
vi.mock('@/lib/session', () => ({
  getSession: mocks.getSession,
  deleteSession: mocks.deleteSession,
}));

import { POST as poll } from '@/app/api/auth/oauth/poll/route';
import { POST as logout } from '@/app/api/auth/logout/route';
import { OAuthTokenStore } from '@/lib/oauth-token-store';

const sessionsFile = path.join(mocks.dataDir, 'sessions.json');
const tokensFile = path.join(mocks.dataDir, 'oauth_tokens.enc');

function pollRequest() {
  return new NextRequest('https://app.example.test/api/auth/oauth/poll', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceCode: 'device-1', accountId: ACCOUNT_ID }),
  });
}

function logoutRequest() {
  return new NextRequest('https://app.example.test/api/auth/logout', { method: 'POST' });
}

function storedSession(sessionId: string) {
  return {
    sessionId,
    accountId: ACCOUNT_ID,
    email: 'user@example.test',
    expiresAt: Date.now() + HOUR,
    cookieValue: `cookie-${sessionId}`,
  };
}

function signOutOf(sessionId: string): void {
  mocks.currentSessionId = sessionId;
  mocks.getSession.mockResolvedValue({
    ...storedSession(sessionId),
    createdAt: Date.now(),
  });
}

describe('device flow completion and sign-out', () => {
  beforeEach(async () => {
    await fs.mkdir(mocks.dataDir, { recursive: true });
    await fs.rm(sessionsFile, { force: true });
    await fs.rm(tokensFile, { force: true });
    vi.clearAllMocks();
    mocks.currentSessionId = '';
    mocks.onDeleteSession = null;
    mocks.getJmapSession.mockResolvedValue({
      primaryAccounts: { mail: ACCOUNT_ID },
      accounts: { [ACCOUNT_ID]: { id: ACCOUNT_ID, name: 'user@example.test' } },
    });
    // Stands in for lib/session.deleteSession, whose cookie is not visible here.
    mocks.deleteSession.mockImplementation(async () => {
      mocks.onDeleteSession?.();
      const sessions = JSON.parse(await fs.readFile(sessionsFile, 'utf-8').catch(() => '{}'));
      delete sessions[mocks.currentSessionId];
      await fs.writeFile(sessionsFile, JSON.stringify(sessions));
    });
  });

  afterAll(async () => {
    await fs.rm(mocks.dataDir, { recursive: true, force: true });
  });

  it('stores the polled token and drops it on the sign-out that follows', async () => {
    const pollResponse = await poll(pollRequest());
    expect(pollResponse.status).toBe(200);
    await expect(pollResponse.json()).resolves.toMatchObject({ success: true });

    await expect(new OAuthTokenStore().getToken(ACCOUNT_ID)).resolves.toMatchObject({
      accessToken: 'polled-access-token',
    });

    await fs.writeFile(sessionsFile, JSON.stringify({ sess_only: storedSession('sess_only') }));
    signOutOf('sess_only');

    // Sign-out serializes on the account lock the poll used, so it sees the
    // token the poll just stored instead of racing with it.
    const logoutResponse = await logout(logoutRequest());

    expect(logoutResponse.status).toBe(200);
    expect(mocks.revokeToken).toHaveBeenCalledOnce();
    await expect(new OAuthTokenStore().getToken(ACCOUNT_ID)).resolves.toBeNull();
    await expect(fs.readFile(sessionsFile, 'utf-8')).resolves.toBe('{}');
  });

  it('stores the polled token while holding the account lock', async () => {
    const accountDigest = crypto.createHash('sha256').update(ACCOUNT_ID).digest('hex');
    const lockPath = path.join(mocks.dataDir, `oauth-refresh_${accountDigest}.json.lock`);

    const realSaveToken = OAuthTokenStore.prototype.saveToken;
    let lockHeldDuringSave: boolean | null = null;
    const spy = vi
      .spyOn(OAuthTokenStore.prototype, 'saveToken')
      .mockImplementation(async function (this: OAuthTokenStore, ...args: Parameters<typeof realSaveToken>) {
        lockHeldDuringSave = await fs.access(lockPath).then(
          () => true,
          () => false
        );
        return realSaveToken.apply(this, args);
      });

    try {
      await poll(pollRequest());
    } finally {
      spy.mockRestore();
    }

    expect(lockHeldDuringSave).toBe(true);
  });

  it('keeps the polled token while another device is still signed in', async () => {
    await poll(pollRequest());
    await fs.writeFile(
      sessionsFile,
      JSON.stringify({
        sess_other: storedSession('sess_other'),
        sess_device: storedSession('sess_device'),
      })
    );
    signOutOf('sess_device');

    const logoutResponse = await logout(logoutRequest());

    expect(logoutResponse.status).toBe(200);
    expect(mocks.revokeToken).not.toHaveBeenCalled();
    await expect(new OAuthTokenStore().getToken(ACCOUNT_ID)).resolves.toMatchObject({
      accessToken: 'polled-access-token',
    });
  });

  it('serializes a sign-out that starts while the poll is still verifying', async () => {
    let openVerify!: () => void;
    let releaseVerify!: () => void;
    const verifyOpened = new Promise<void>((resolve) => {
      openVerify = resolve;
    });
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    mocks.getJmapSession.mockImplementation(async () => {
      openVerify();
      await verifyGate;
      return {
        primaryAccounts: { mail: ACCOUNT_ID },
        accounts: { [ACCOUNT_ID]: { id: ACCOUNT_ID, name: 'user@example.test' } },
      };
    });

    let signOutInsideLock!: () => void;
    const signOutStarted = new Promise<void>((resolve) => {
      signOutInsideLock = resolve;
    });
    mocks.onDeleteSession = () => signOutInsideLock();

    await fs.writeFile(sessionsFile, JSON.stringify({ sess_only: storedSession('sess_only') }));
    signOutOf('sess_only');

    const pollPromise = poll(pollRequest());
    await verifyOpened;

    // Sign-out begins before the poll has answered, and finishes its locked
    // section while the poll is still talking to the mail server.
    const logoutPromise = logout(logoutRequest());
    await signOutStarted;
    releaseVerify();

    const [pollResponse, logoutResponse] = await Promise.all([pollPromise, logoutPromise]);

    expect(logoutResponse.status).toBe(200);
    expect(pollResponse.status).toBe(200);
    await expect(pollResponse.json()).resolves.toMatchObject({ success: true });
    // Neither side hit a lock timeout, and the token is written last under the
    // lock, so the newest sign-in keeps it.
    await expect(new OAuthTokenStore().getToken(ACCOUNT_ID)).resolves.toMatchObject({
      accessToken: 'polled-access-token',
    });
  });
});
