import { cookies } from 'next/headers';
import crypto from 'node:crypto';
import {
  getSessionByCookie,
  saveSession as saveSessionToStorage,
  deleteSession as deleteSessionFromStorage,
  updateSessionIfPresent,
  type StoredSession,
} from './storage';
import { SecurityLogger } from './security-logger';

const SESSION_COOKIE_NAME = 'mail_session';
// Sliding window: a session dies only after this long without any request.
const SESSION_DURATION = 30 * 24 * 60 * 60 * 1000;
// Renew at most once a day so the sessions file is not rewritten on every request.
const SESSION_RENEW_INTERVAL = 24 * 60 * 60 * 1000;

/**
 * Allowlist for accountId characters.
 * Stalwart accountIds are typically email addresses or similar identifiers.
 * Rejecting unexpected characters here is a belt-and-suspenders guard
 * against IDOR/path-traversal if an accountId were ever used as a path segment.
 */
const ACCOUNT_ID_RE = /^[a-zA-Z0-9@._\-+]{1,256}$/;

function isValidAccountId(accountId: string): boolean {
  return ACCOUNT_ID_RE.test(accountId);
}
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;

export interface SessionData {
  sessionId: string;
  accountId: string;
  email: string;
  expiresAt: number;
  createdAt: number;
}

/**
 * Derive a 32-byte AES key from SESSION_SECRET via HKDF-SHA256.
 * Uses a distinct context string from storage.ts so session cookies and
 * storage blobs use different encryption keys.
 */
function getEncryptionKey(): Buffer {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('SESSION_SECRET env var must be set and at least 32 characters long');
  }
  const prk = crypto.createHmac('sha256', 'mailclient-hkdf-salt-v1')
    .update(secret)
    .digest();
  const okm = crypto.createHmac('sha256', prk)
    .update('session-cookie-v1\x01')
    .digest();
  return okm;
}

function encryptSessionData(data: SessionData): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(data), 'utf8'),
    cipher.final()
  ]);
  
  const tag = cipher.getAuthTag();
  
  return Buffer.concat([
    iv,
    tag,
    encrypted
  ]).toString('base64url');
}

export async function createSession(
  accountId: string,
  email: string,
  request?: Request
): Promise<string> {
  if (!isValidAccountId(accountId)) {
    throw new Error(`Invalid accountId format: ${JSON.stringify(accountId)}`);
  }

  const sessionId = `sess_${crypto.randomBytes(32).toString('base64url')}`;
  const expiresAt = Date.now() + SESSION_DURATION;
  const createdAt = Date.now();

  const session: SessionData = {
    sessionId,
    accountId,
    email,
    expiresAt,
    createdAt,
  };

  const encryptedSession = encryptSessionData(session);
  const cookieStore = await cookies();
  // Always use secure cookies in production (we're behind reverse proxy with HTTPS)
  // Trust proxy is enabled via TRUST_PROXY env var, so req.protocol will be https
  const isProduction = process.env.NODE_ENV === 'production';
  const secureCookie = isProduction || process.env.USE_HTTPS === 'true';
  cookieStore.set(SESSION_COOKIE_NAME, encryptedSession, {
    httpOnly: true,
    secure: secureCookie,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_DURATION / 1000,
  });

  const storedSession: StoredSession = {
    sessionId,
    accountId,
    email,
    expiresAt,
    cookieValue: encryptedSession,
  };
  await saveSessionToStorage(storedSession);

  if (request) {
    SecurityLogger.logSessionCreated(request, email, accountId);
  }

  return sessionId;
}

export async function regenerateSession(
  oldSessionId: string,
  accountId: string,
  email: string,
  request?: Request
): Promise<string> {
  await deleteSessionFromStorage(oldSessionId);
  return createSession(accountId, email, request);
}

/**
 * Return the session named by the current cookie.
 *
 * The sessions table is the single source of truth: a cookie that decrypts is
 * not a session by itself, because logout removes only the stored record. The
 * request argument is kept for API compatibility and is not used.
 *
 * Args:
 *   _request: Unused; retained so callers do not change.
 *
 * Returns:
 *   The stored session, or null when it is missing or expired.
 */
export async function getSession(_request?: Request): Promise<SessionData | null> {
  const cookieStore = await cookies();
  const encryptedSession = cookieStore.get(SESSION_COOKIE_NAME)?.value;

  if (!encryptedSession) {
    return null;
  }

  // The sessions table is the only source of truth. A cookie that was removed
  // on logout must never be resurrected just because it still decrypts.
  const storedSession = await getSessionByCookie(encryptedSession);

  if (!storedSession) {
    await deleteSession();
    return null;
  }

  const session: SessionData = {
    sessionId: storedSession.sessionId,
    accountId: storedSession.accountId,
    email: storedSession.email,
    expiresAt: storedSession.expiresAt,
    createdAt: Date.now(),
  };

  const now = Date.now();
  if (session.expiresAt - now < SESSION_DURATION - SESSION_RENEW_INTERVAL) {
    // Renewal re-checks the stored record under the lock: a logout that landed
    // since the read above must not be undone by this request.
    const renewed = await updateSessionIfPresent(storedSession.sessionId, (current) => ({
      ...current,
      expiresAt: now + SESSION_DURATION,
    }));

    if (!renewed) {
      await deleteSession();
      return null;
    }

    session.expiresAt = renewed.expiresAt;

    const isProduction = process.env.NODE_ENV === 'production';
    const secureCookie = isProduction || process.env.USE_HTTPS === 'true';
    try {
      cookieStore.set(SESSION_COOKIE_NAME, encryptedSession, {
        httpOnly: true,
        secure: secureCookie,
        sameSite: 'lax',
        path: '/',
        maxAge: SESSION_DURATION / 1000,
      });
    } catch {
      // Cookies are read-only in Server Components; storage expiry is authoritative
      // and the cookie maxAge is refreshed by the next renewal in a Route Handler.
    }
  }

  return session;
}

/**
 * Delete the current session from storage and clear its cookie.
 *
 * The stored record is looked up by cookie value, so logout works even after
 * the cookie payload is no longer decrypted anywhere.
 */
export async function deleteSession(): Promise<void> {
  const cookieStore = await cookies();
  const encryptedSession = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  
  if (encryptedSession) {
    const storedSession = await getSessionByCookie(encryptedSession);
    if (storedSession) {
      await deleteSessionFromStorage(storedSession.sessionId);
    }
  }

  const isProduction = process.env.NODE_ENV === 'production';
  const secureCookie = isProduction || process.env.USE_HTTPS === 'true';
  try {
    cookieStore.set(SESSION_COOKIE_NAME, '', {
      httpOnly: true,
      secure: secureCookie,
      sameSite: 'lax',
      path: '/',
      maxAge: 0,
      expires: new Date(0),
    });
  } catch {
    // Cookies are read-only in Server Components; the stored record removed
    // above is authoritative, so a leftover cookie is rejected when it is read.
  }
}
