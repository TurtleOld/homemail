import { createHash, createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

type FirebaseServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
};

type TokenResponse = {
  access_token?: string;
  expires_in?: number;
};

type FcmErrorPayload = {
  error?: {
    status?: string;
    message?: string;
    details?: Array<{
      errorCode?: string;
    }>;
  };
};

/** Result of sending a data-only wake-up push to a single FCM token. */
export type FcmSendTokenResult = 'sent' | 'unregistered';

/** Raised when FCM delivery is attempted without a configured service account. */
export class FcmNotConfiguredError extends Error {
  constructor() {
    super('[fcm] Firebase service account is not configured');
    this.name = 'FcmNotConfiguredError';
  }
}

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_API_BASE = 'https://fcm.googleapis.com/v1/projects';
const REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_LIFETIME_SECONDS = 3600;
const TOKEN_REFRESH_MARGIN_MS = 60_000;

type CachedToken = {
  key: string;
  token: string;
  expiresAt: number;
};

let cachedToken: CachedToken | null = null;
let warnedMissingConfig = false;
const tokenRequests = new Map<string, Promise<string>>();

function readServiceAccount(): FirebaseServiceAccount | null {
  let raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  let source = 'FIREBASE_SERVICE_ACCOUNT_JSON';
  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH?.trim();

  if (!raw && serviceAccountPath) {
    source = 'FIREBASE_SERVICE_ACCOUNT_PATH';
    try {
      raw = readFileSync(serviceAccountPath, 'utf8').trim();
    } catch (error) {
      throw new Error(
        `[fcm] Failed to read FIREBASE_SERVICE_ACCOUNT_PATH: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  if (!raw) {
    if (!warnedMissingConfig) {
      warnedMissingConfig = true;
      console.warn(
        '[fcm] FIREBASE_SERVICE_ACCOUNT_JSON and FIREBASE_SERVICE_ACCOUNT_PATH are missing, wake-up ping is disabled'
      );
    }
    return null;
  }

  let parsed: Partial<FirebaseServiceAccount>;
  try {
    parsed = JSON.parse(raw) as Partial<FirebaseServiceAccount>;
  } catch (error) {
    throw new Error(
      `[fcm] Invalid ${source}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (!parsed.project_id || !parsed.client_email || !parsed.private_key) {
    return null;
  }

  return {
    project_id: parsed.project_id,
    client_email: parsed.client_email,
    private_key: parsed.private_key.replace(/\\n/g, '\n'),
  };
}

function encodeBase64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function createAssertion(serviceAccount: FirebaseServiceAccount): string {
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = encodeBase64Url(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: FCM_SCOPE,
      aud: TOKEN_URL,
      iat: now,
      exp: now + TOKEN_LIFETIME_SECONDS,
    })
  );
  const unsigned = `${header}.${payload}`;
  const signature = createSign('RSA-SHA256')
    .update(unsigned)
    .sign(serviceAccount.private_key);

  return `${unsigned}.${encodeBase64Url(signature)}`;
}

function credentialsKey(serviceAccount: FirebaseServiceAccount): string {
  return createHash('sha256')
    .update(`${serviceAccount.client_email}\0${serviceAccount.project_id}\0${serviceAccount.private_key}`)
    .digest('hex');
}

/**
 * Exchanges the service-account assertion for an FCM access token.
 *
 * The token is reused until shortly before expiry so a burst of wake-up pings
 * does not issue one OAuth request per message.
 */
async function getAccessToken(serviceAccount: FirebaseServiceAccount): Promise<string> {
  const key = credentialsKey(serviceAccount);
  if (
    cachedToken &&
    cachedToken.key === key &&
    cachedToken.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()
  ) {
    return cachedToken.token;
  }

  const pending = tokenRequests.get(key);
  if (pending) {
    return pending;
  }

  const request = (async () => {
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: createAssertion(serviceAccount),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const body = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
      throw new Error(`[fcm] OAuth token request failed: ${response.status}${body ? ` ${body}` : ''}`);
    }

    const data = (await response.json()) as TokenResponse;
    if (!data.access_token) {
      throw new Error('[fcm] OAuth token response is missing access_token');
    }

    const expiresIn =
      typeof data.expires_in === 'number' &&
      Number.isFinite(data.expires_in) &&
      data.expires_in > 0
        ? data.expires_in
        : TOKEN_LIFETIME_SECONDS;
    cachedToken = {
      key,
      token: data.access_token,
      expiresAt: Date.now() + expiresIn * 1000,
    };
    return data.access_token;
  })();

  tokenRequests.set(key, request);
  try {
    return await request;
  } finally {
    if (tokenRequests.get(key) === request) {
      tokenRequests.delete(key);
    }
  }
}

function isUnregisteredResponse(status: number, body: string): boolean {
  if (status === 404) {
    return true;
  }

  if (!body) {
    return false;
  }

  try {
    const parsed = JSON.parse(body) as FcmErrorPayload;
    if (parsed.error?.status === 'NOT_FOUND') {
      return true;
    }
    if (parsed.error?.details?.some((detail) => detail.errorCode === 'UNREGISTERED')) {
      return true;
    }
    return parsed.error?.message?.includes('UNREGISTERED') ?? false;
  } catch {
    return body.includes('UNREGISTERED');
  }
}

/**
 * Sends a data-only JMAP state-change ping to a single FCM registration token.
 *
 * No message metadata is included in the payload so sensitive mail details
 * never pass through Google's push infrastructure.
 *
 * Args:
 *   token: Device FCM registration token.
 *
 * Returns:
 *   `'sent'` when FCM accepts the message, or `'unregistered'` when the token
 *   is no longer valid (HTTP 404 or `UNREGISTERED`).
 *
 * Raises:
 *   FcmNotConfiguredError: No Firebase service account is configured.
 *   Error: OAuth exchange or FCM send fails for another reason.
 */
export async function sendPushToToken({ token }: { token: string }): Promise<FcmSendTokenResult> {
  const normalizedToken = token.trim();
  if (!normalizedToken) {
    return 'unregistered';
  }

  const serviceAccount = readServiceAccount();
  if (!serviceAccount) {
    throw new FcmNotConfiguredError();
  }

  const accessToken = await getAccessToken(serviceAccount);
  const response = await fetch(
    `${FCM_API_BASE}/${encodeURIComponent(serviceAccount.project_id)}/messages:send`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: {
          token: normalizedToken,
          data: {
            type: 'jmap_state_change',
          },
          android: {
            priority: 'HIGH',
          },
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }
  );

  if (!response.ok) {
    if (response.status === 401) {
      const key = credentialsKey(serviceAccount);
      if (cachedToken?.key === key && cachedToken.token === accessToken) {
        cachedToken = null;
      }
    }
    const body = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
    if (isUnregisteredResponse(response.status, body)) {
      return 'unregistered';
    }
    throw new Error(`[fcm] Send failed: ${response.status}${body ? ` ${body}` : ''}`);
  }

  return 'sent';
}

/**
 * Wakes sleeping clients so they poll the ntfy topic of their account.
 *
 * Args:
 *   topic: Topic shared by ntfy and Firebase; `derivePushTopic` produces a name
 *     both services accept, and the payload repeats it so clients poll exactly it.
 */
export async function sendWakeUpPing({ topic }: { topic: string }): Promise<void> {
  const normalizedTopic = topic.trim();
  if (!normalizedTopic) {
    return;
  }

  const serviceAccount = readServiceAccount();
  if (!serviceAccount) {
    return;
  }

  const accessToken = await getAccessToken(serviceAccount);
  const response = await fetch(
    `${FCM_API_BASE}/${encodeURIComponent(serviceAccount.project_id)}/messages:send`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: {
          topic: normalizedTopic,
          android: {
            priority: 'high',
            // Keep the wake-up ping alive while the device is in doze/offline;
            // the actual payload stays available in ntfy for 12 hours.
            ttl: '3600s',
          },
          data: {
            topic: normalizedTopic,
          },
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }
  );

  if (!response.ok) {
    if (response.status === 401) {
      const key = credentialsKey(serviceAccount);
      if (cachedToken?.key === key && cachedToken.token === accessToken) {
        cachedToken = null;
      }
    }
    const body = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
    throw new Error(`[fcm] Send failed: ${response.status}${body ? ` ${body}` : ''}`);
  }
}
