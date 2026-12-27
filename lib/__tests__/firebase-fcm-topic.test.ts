import { generateKeyPairSync, createVerify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { derivePushTopic } from '@/lib/push-topic';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const SERVICE_ACCOUNT = {
  project_id: 'homemail-test',
  client_email: 'firebase@example.test',
  private_key: privateKey,
};

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

interface FetchCall {
  url: string;
  init?: RequestInit;
}

/**
 * Stubs the two external HTTP hops of the FCM wake-up ping.
 *
 * Args:
 *   tokenResponse: Response returned by the OAuth token endpoint.
 *   sendResponse: Response returned by the FCM send endpoint.
 *
 * Returns:
 *   Recorded requests to both endpoints.
 */
function stubFcmFetch(
  tokenResponse: unknown = { access_token: 'access-token', expires_in: 3600, token_type: 'Bearer' },
  sendResponse: unknown = { name: 'projects/homemail-test/messages/1' }
): FetchCall[] {
  const calls: FetchCall[] = [];
  const tokens: Array<unknown> = [tokenResponse];
  const sends: Array<unknown> = [sendResponse];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const body = url === TOKEN_URL ? tokens.shift() : sends.shift();
      return {
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      };
    })
  );

  return calls;
}

/** Loads a fresh module so the in-memory access token cache starts empty. */
async function loadFcm(): Promise<typeof import('@/lib/firebase-fcm')> {
  vi.resetModules();
  return import('@/lib/firebase-fcm');
}

describe('sendWakeUpPing', () => {
  beforeEach(() => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify(SERVICE_ACCOUNT);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  });

  it('sends an HTTP v1 message on the account topic with a signed service-account assertion', async () => {
    const topic = derivePushTopic('user@example.test');
    const calls = stubFcmFetch();
    const { sendWakeUpPing } = await loadFcm();

    await sendWakeUpPing({ topic });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(TOKEN_URL);

    const assertion = new URLSearchParams(String(calls[0]?.init?.body)).get('assertion') ?? '';
    const [header, payload, signature] = assertion.split('.');
    expect(header).toBeTruthy();
    expect(payload).toBeTruthy();
    expect(signature).toBeTruthy();

    expect(JSON.parse(Buffer.from(header!, 'base64url').toString('utf8'))).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8'));
    expect(claims).toMatchObject({
      iss: SERVICE_ACCOUNT.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: TOKEN_URL,
    });
    expect(claims.exp).toBeGreaterThan(claims.iat);

    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    expect(verifier.verify(publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);

    expect(calls[1]?.url).toBe(
      `https://fcm.googleapis.com/v1/projects/${SERVICE_ACCOUNT.project_id}/messages:send`
    );
    expect(new Headers(calls[1]?.init?.headers).get('authorization')).toBe('Bearer access-token');
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      message: {
        topic,
        android: { priority: 'high', ttl: '3600s' },
        data: { topic },
      },
    });
  });

  it('routes a verbatim Android account topic unchanged', async () => {
    const topic = derivePushTopic('acc-1');
    const calls = stubFcmFetch();
    const { sendWakeUpPing } = await loadFcm();

    await sendWakeUpPing({ topic });

    expect(JSON.parse(String(calls[1]?.init?.body)).message).toMatchObject({
      topic: 'homemail-user-acc-1',
      data: { topic: 'homemail-user-acc-1' },
    });
  });

  it('reuses the cached access token for later pings', async () => {
    const calls = stubFcmFetch();
    const { sendWakeUpPing } = await loadFcm();

    await sendWakeUpPing({ topic: 'homemail-user-acc-1' });
    await sendWakeUpPing({ topic: 'homemail-user-acc-2' });

    expect(calls.filter((call) => call.url === TOKEN_URL)).toHaveLength(1);
    expect(calls.filter((call) => call.url.endsWith('/messages:send'))).toHaveLength(2);
  });

  it('drops the cached token when FCM answers 401 and uses a fresh one next time', async () => {
    const calls: FetchCall[] = [];
    const tokens = ['access-1', 'access-2'];
    let sends = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url === TOKEN_URL) {
          const token = tokens.shift();
          const payload = { access_token: token, expires_in: 3600, token_type: 'Bearer' };
          return {
            ok: true,
            status: 200,
            json: async () => payload,
            text: async (): Promise<string> => JSON.stringify(payload),
          };
        }
        sends += 1;
        if (sends === 1) {
          return {
            ok: false,
            status: 401,
            json: async () => ({}),
            text: async () => 'unauthorized',
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ name: 'projects/homemail-test/messages/2' }),
          text: async (): Promise<string> => '',
        };
      })
    );
    const { sendWakeUpPing } = await loadFcm();

    await expect(sendWakeUpPing({ topic: 'homemail-user-acc-1' })).rejects.toThrow(/401/);
    await sendWakeUpPing({ topic: 'homemail-user-acc-1' });

    expect(calls.filter((call) => call.url === TOKEN_URL)).toHaveLength(2);
    const lastSend = calls.filter((call) => call.url.endsWith('/messages:send')).at(-1)!;
    expect(new Headers(lastSend.init?.headers).get('authorization')).toBe('Bearer access-2');
  });

  it('deduplicates concurrent token requests', async () => {
    const calls: FetchCall[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url === TOKEN_URL) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          const payload = { access_token: 'shared-token', expires_in: 3600, token_type: 'Bearer' };
          return {
            ok: true,
            status: 200,
            json: async () => payload,
            text: async (): Promise<string> => JSON.stringify(payload),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ name: 'projects/homemail-test/messages/1' }),
          text: async (): Promise<string> => '',
        };
      })
    );
    const { sendWakeUpPing } = await loadFcm();

    await Promise.all([
      sendWakeUpPing({ topic: 'homemail-user-acc-1' }),
      sendWakeUpPing({ topic: 'homemail-user-acc-2' }),
    ]);

    expect(calls.filter((call) => call.url === TOKEN_URL)).toHaveLength(1);
    const sends = calls.filter((call) => call.url.endsWith('/messages:send'));
    expect(sends).toHaveLength(2);
    expect(
      sends.every(
        (call) => new Headers(call.init?.headers).get('authorization') === 'Bearer shared-token'
      )
    ).toBe(true);
  });

  it('falls back to the default lifetime when expires_in is not a positive finite number', async () => {
    const calls = stubFcmFetch({ access_token: 'access-token', expires_in: 0, token_type: 'Bearer' });
    const { sendWakeUpPing } = await loadFcm();

    await sendWakeUpPing({ topic: 'homemail-user-acc-1' });
    await sendWakeUpPing({ topic: 'homemail-user-acc-2' });

    expect(calls.filter((call) => call.url === TOKEN_URL)).toHaveLength(1);
    expect(calls.filter((call) => call.url.endsWith('/messages:send'))).toHaveLength(2);
  });

  it('sends nothing for an empty topic', async () => {
    const calls = stubFcmFetch();
    const { sendWakeUpPing } = await loadFcm();

    await sendWakeUpPing({ topic: '   ' });

    expect(calls).toHaveLength(0);
  });

  it('sends nothing when the service account is not configured', async () => {
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    const calls = stubFcmFetch();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sendWakeUpPing } = await loadFcm();

    await sendWakeUpPing({ topic: 'homemail-user-acc-1' });

    expect(calls).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('FIREBASE_SERVICE_ACCOUNT_JSON and FIREBASE_SERVICE_ACCOUNT_PATH are missing')
    );
  });

  it('fails when the token endpoint rejects the assertion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 401,
        json: async () => ({}),
        text: async () => 'invalid_grant',
      }))
    );
    const { sendWakeUpPing } = await loadFcm();

    await expect(sendWakeUpPing({ topic: 'homemail-user-acc-1' })).rejects.toThrow(
      /OAuth token request failed: 401/
    );
  });
});
