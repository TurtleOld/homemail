import { generateKeyPairSync, createVerify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as registerPost, PUT as registerPut } from '@/app/api/push/fcm/register/route';
import { DELETE as registerDelete } from '@/app/api/push/fcm/register/[channelId]/route';
import { POST as hookPost } from '@/app/api/push/fcm/hook/[channelId]/route';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const SERVICE_ACCOUNT = {
  project_id: 'homemail-relay-test',
  client_email: 'relay@example.test',
  private_key: privateKey,
};

const APP_ORIGIN = 'https://mail.example.test';
const STALWART_URL = 'https://stalwart.internal.test';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SEND_URL = `https://fcm.googleapis.com/v1/projects/${SERVICE_ACCOUNT.project_id}/messages:send`;

const MISSING_CHANNEL_ID = 'f'.repeat(64);

interface RecordedFetch {
  url: string;
  init?: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeRequest(
  pathname: string,
  method: string,
  options: { token?: string; body?: unknown } = {}
): NextRequest {
  const headers: Record<string, string> = {};
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  return new NextRequest(`${APP_ORIGIN}${pathname}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

function stubRelayFetch(options: {
  sessions?: Record<string, { primaryAccountId: string; username?: string }>;
  fcmStatus?: number;
  fcmBody?: unknown;
} = {}): RecordedFetch[] {
  const calls: RecordedFetch[] = [];
  const sessions = options.sessions ?? {
    'token-alice': { primaryAccountId: 'acc-alice', username: 'alice' },
    'token-bob': { primaryAccountId: 'acc-bob', username: 'bob' },
  };
  const fcmStatus = options.fcmStatus ?? 200;
  const fcmBody = options.fcmBody ?? { name: 'projects/homemail-relay-test/messages/1' };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });

      if (url === `${STALWART_URL}/jmap/session`) {
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        const token = auth.replace(/^Bearer\s+/i, '');
        const session = sessions[token];
        if (!session) {
          return jsonResponse({ error: 'unauthorized' }, 401);
        }
        return jsonResponse({
          username: session.username,
          primaryAccounts: { mail: session.primaryAccountId },
          accounts: { [session.primaryAccountId]: { name: session.username ?? session.primaryAccountId } },
        });
      }

      if (url === TOKEN_URL) {
        return jsonResponse({
          access_token: 'fcm-access-token',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }

      if (url === FCM_SEND_URL) {
        return jsonResponse(fcmBody, fcmStatus);
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    })
  );

  return calls;
}

describe('sendPushToToken', () => {
  let tempDir: string | null = null;

  beforeEach(() => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify(SERVICE_ACCOUNT);
    delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('sends a data-only high-priority payload with a signed RS256 assertion', async () => {
    const calls = stubRelayFetch();
    vi.resetModules();
    const { sendPushToToken } = await import('@/lib/firebase-fcm');

    const result = await sendPushToToken({ token: 'device-token-123' });

    expect(result).toBe('sent');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(TOKEN_URL);

    const assertion = new URLSearchParams(String(calls[0]?.init?.body)).get('assertion') ?? '';
    const [header, payload, signature] = assertion.split('.');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    expect(verifier.verify(publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);

    expect(calls[1]?.url).toBe(FCM_SEND_URL);
    const body = JSON.parse(String(calls[1]?.init?.body));
    expect(body).toEqual({
      message: {
        token: 'device-token-123',
        data: {
          type: 'jmap_state_change',
        },
        android: {
          priority: 'HIGH',
        },
      },
    });
    expect(body.message.notification).toBeUndefined();
  });

  it('loads the service account from FIREBASE_SERVICE_ACCOUNT_PATH', async () => {
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    tempDir = mkdtempSync(path.join(tmpdir(), 'homemail-fcm-sa-'));
    const saPath = path.join(tempDir, 'service-account.json');
    writeFileSync(saPath, JSON.stringify(SERVICE_ACCOUNT), 'utf8');
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH = saPath;

    const calls = stubRelayFetch();
    vi.resetModules();
    const { sendPushToToken } = await import('@/lib/firebase-fcm');

    const result = await sendPushToToken({ token: 'device-token-from-file' });

    expect(result).toBe('sent');
    expect(calls.some((call) => call.url === FCM_SEND_URL)).toBe(true);
  });

  it('throws with FIREBASE_SERVICE_ACCOUNT_PATH when the file contains invalid JSON', async () => {
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    tempDir = mkdtempSync(path.join(tmpdir(), 'homemail-fcm-sa-'));
    const saPath = path.join(tempDir, 'invalid.json');
    writeFileSync(saPath, '{not-json', 'utf8');
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH = saPath;

    vi.resetModules();
    const { sendPushToToken } = await import('@/lib/firebase-fcm');

    await expect(sendPushToToken({ token: 'device-token-from-file' })).rejects.toThrow(
      /Invalid FIREBASE_SERVICE_ACCOUNT_PATH/
    );
  });

  it('returns unregistered when FCM responds with UNREGISTERED', async () => {
    stubRelayFetch({
      fcmStatus: 400,
      fcmBody: {
        error: {
          status: 'INVALID_ARGUMENT',
          message: 'Registration token is no longer valid',
          details: [{ errorCode: 'UNREGISTERED' }],
        },
      },
    });
    vi.resetModules();
    const { sendPushToToken } = await import('@/lib/firebase-fcm');

    await expect(sendPushToToken({ token: 'stale-token' })).resolves.toBe('unregistered');
  });

  it('returns unregistered when FCM responds with 404', async () => {
    stubRelayFetch({
      fcmStatus: 404,
      fcmBody: { error: { status: 'NOT_FOUND', message: 'Requested entity was not found.' } },
    });
    vi.resetModules();
    const { sendPushToToken } = await import('@/lib/firebase-fcm');

    await expect(sendPushToToken({ token: 'missing-token' })).resolves.toBe('unregistered');
  });
});

describe('FCM push relay routes', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'homemail-fcm-relay-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'a'.repeat(32);
    process.env.NEXT_PUBLIC_APP_URL = APP_ORIGIN;
    process.env.STALWART_BASE_URL = STALWART_URL;
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify(SERVICE_ACCOUNT);
    delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
    delete process.env.SESSION_SECRET;
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.STALWART_BASE_URL;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  });

  it('returns 401 when Authorization bearer token is missing or rejected', async () => {
    stubRelayFetch();

    const missingPost = await registerPost(
      makeRequest('/api/push/fcm/register', 'POST', { body: { fcmToken: 'tok-1' } })
    );
    const invalidPut = await registerPut(
      makeRequest('/api/push/fcm/register', 'PUT', {
        token: 'bad-token',
        body: { channelId: MISSING_CHANNEL_ID, fcmToken: 'tok-1' },
      })
    );
    const invalidDelete = await registerDelete(
      makeRequest(`/api/push/fcm/register/${MISSING_CHANNEL_ID}`, 'DELETE', { token: 'bad-token' }),
      { params: Promise.resolve({ channelId: MISSING_CHANNEL_ID }) }
    );

    expect(missingPost.status).toBe(401);
    expect(invalidPut.status).toBe(401);
    expect(invalidDelete.status).toBe(401);
  });

  it('registers, updates, and deletes a channel owned by the authenticated user', async () => {
    stubRelayFetch();

    const createRes = await registerPost(
      makeRequest('/api/push/fcm/register', 'POST', {
        token: 'token-alice',
        body: { fcmToken: 'alice-fcm-token-1' },
      })
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { channelId: string; hookUrl: string };
    expect(created.channelId).toMatch(/^[0-9a-f]{64}$/);
    expect(created.hookUrl).toBe(`${APP_ORIGIN}/api/push/fcm/hook/${created.channelId}`);

    const updateRes = await registerPut(
      makeRequest('/api/push/fcm/register', 'PUT', {
        token: 'token-alice',
        body: { channelId: created.channelId, fcmToken: 'alice-fcm-token-2' },
      })
    );
    expect(updateRes.status).toBe(200);
    await expect(updateRes.json()).resolves.toEqual(created);

    const reRegisterRes = await registerPost(
      makeRequest('/api/push/fcm/register', 'POST', {
        token: 'token-alice',
        body: { channelId: created.channelId, fcmToken: 'alice-fcm-token-3' },
      })
    );
    expect(reRegisterRes.status).toBe(200);

    const deleteRes = await registerDelete(
      makeRequest(`/api/push/fcm/register/${created.channelId}`, 'DELETE', {
        token: 'token-alice',
      }),
      { params: Promise.resolve({ channelId: created.channelId }) }
    );
    expect(deleteRes.status).toBe(200);
    await expect(deleteRes.json()).resolves.toEqual({ success: true });

    const hookAfterDelete = await hookPost(
      makeRequest(`/api/push/fcm/hook/${created.channelId}`, 'POST'),
      { params: Promise.resolve({ channelId: created.channelId }) }
    );
    expect(hookAfterDelete.status).toBe(404);
  });

  it('rejects overwriting or deleting another user channel with 403', async () => {
    stubRelayFetch();

    const createRes = await registerPost(
      makeRequest('/api/push/fcm/register', 'POST', {
        token: 'token-alice',
        body: { fcmToken: 'alice-fcm-token' },
      })
    );
    const { channelId } = (await createRes.json()) as { channelId: string };

    const bobPost = await registerPost(
      makeRequest('/api/push/fcm/register', 'POST', {
        token: 'token-bob',
        body: { channelId, fcmToken: 'bob-fcm-token' },
      })
    );
    const bobPut = await registerPut(
      makeRequest('/api/push/fcm/register', 'PUT', {
        token: 'token-bob',
        body: { channelId, fcmToken: 'bob-fcm-token' },
      })
    );
    const bobDelete = await registerDelete(
      makeRequest(`/api/push/fcm/register/${channelId}`, 'DELETE', { token: 'token-bob' }),
      { params: Promise.resolve({ channelId }) }
    );

    expect(bobPost.status).toBe(403);
    expect(bobPut.status).toBe(403);
    expect(bobDelete.status).toBe(403);
  });

  it('rejects short or non-hex channelId values with 400', async () => {
    stubRelayFetch();

    const shortPost = await registerPost(
      makeRequest('/api/push/fcm/register', 'POST', {
        token: 'token-alice',
        body: { channelId: 'short-id', fcmToken: 'alice-fcm-token' },
      })
    );
    const shortPut = await registerPut(
      makeRequest('/api/push/fcm/register', 'PUT', {
        token: 'token-alice',
        body: { channelId: 'short-id', fcmToken: 'alice-fcm-token' },
      })
    );
    const shortDelete = await registerDelete(
      makeRequest('/api/push/fcm/register/short-id', 'DELETE', { token: 'token-alice' }),
      { params: Promise.resolve({ channelId: 'short-id' }) }
    );
    const upperHexPost = await registerPost(
      makeRequest('/api/push/fcm/register', 'POST', {
        token: 'token-alice',
        body: { channelId: 'A'.repeat(64), fcmToken: 'alice-fcm-token' },
      })
    );

    expect(shortPost.status).toBe(400);
    expect(shortPut.status).toBe(400);
    expect(shortDelete.status).toBe(400);
    expect(upperHexPost.status).toBe(400);
  });

  it('returns 404 when the hook channel does not exist', async () => {
    stubRelayFetch();

    const res = await hookPost(
      makeRequest(`/api/push/fcm/hook/${MISSING_CHANNEL_ID}`, 'POST'),
      { params: Promise.resolve({ channelId: MISSING_CHANNEL_ID }) }
    );

    expect(res.status).toBe(404);
  });

  it('sends only jmap_state_change on hook without leaking request email data', async () => {
    const calls = stubRelayFetch();

    const createRes = await registerPost(
      makeRequest('/api/push/fcm/register', 'POST', {
        token: 'token-alice',
        body: { fcmToken: 'alice-fcm-token' },
      })
    );
    const { channelId } = (await createRes.json()) as { channelId: string };

    const hookRes = await hookPost(
      makeRequest(`/api/push/fcm/hook/${channelId}`, 'POST', {
        body: {
          '@type': 'StateChange',
          changed: { 'acc-alice': { Email: 'secret-state-123' } },
          subject: 'Confidential Subject',
        },
      }),
      { params: Promise.resolve({ channelId }) }
    );

    expect(hookRes.status).toBe(200);
    await expect(hookRes.json()).resolves.toEqual({ success: true });

    const fcmCall = calls.find((call) => call.url === FCM_SEND_URL);
    expect(fcmCall).toBeDefined();
    const rawPayload = String(fcmCall?.init?.body);
    expect(JSON.parse(rawPayload)).toEqual({
      message: {
        token: 'alice-fcm-token',
        data: { type: 'jmap_state_change' },
        android: { priority: 'HIGH' },
      },
    });
    expect(rawPayload).not.toContain('Confidential Subject');
    expect(rawPayload).not.toContain('secret-state-123');
  });

  it('deletes the dead channel and returns 410 Gone when FCM reports UNREGISTERED', async () => {
    stubRelayFetch({
      fcmStatus: 404,
      fcmBody: {
        error: {
          status: 'NOT_FOUND',
          details: [{ errorCode: 'UNREGISTERED' }],
        },
      },
    });

    const createRes = await registerPost(
      makeRequest('/api/push/fcm/register', 'POST', {
        token: 'token-alice',
        body: { fcmToken: 'dead-fcm-token' },
      })
    );
    const { channelId } = (await createRes.json()) as { channelId: string };

    const firstHook = await hookPost(makeRequest(`/api/push/fcm/hook/${channelId}`, 'POST'), {
      params: Promise.resolve({ channelId }),
    });
    expect(firstHook.status).toBe(410);

    const secondHook = await hookPost(makeRequest(`/api/push/fcm/hook/${channelId}`, 'POST'), {
      params: Promise.resolve({ channelId }),
    });
    expect(secondHook.status).toBe(404);
  });
});
