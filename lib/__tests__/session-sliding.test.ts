import { beforeEach, describe, expect, it, vi } from 'vitest';

const DAY = 24 * 60 * 60 * 1000;
const cookieJar = new Map<string, string>();
const cookieStore = {
  get: (name: string) => (cookieJar.has(name) ? { value: cookieJar.get(name)! } : undefined),
  set: vi.fn((name: string, value: string) => cookieJar.set(name, value)),
};
type StoredSessionRecord = {
  sessionId: string;
  accountId: string;
  email: string;
  expiresAt: number;
  cookieValue: string;
};

const stored = new Map<string, StoredSessionRecord>();

// Lets a test act between the read of the stored session and the renewal.
let onSessionLookup: (() => void) | null = null;

vi.mock('next/headers', () => ({ cookies: async () => cookieStore }));
vi.mock('../storage', () => ({
  getSessionByCookie: async (value: string) => {
    const found = [...stored.values()].find((s) => s.cookieValue === value && s.expiresAt > Date.now()) ?? null;
    if (onSessionLookup) {
      const hook = onSessionLookup;
      onSessionLookup = null;
      hook();
    }
    return found;
  },
  saveSession: async (s: { sessionId: string } & Record<string, unknown>) => { stored.set(s.sessionId, s as never); },
  deleteSession: async (id: string) => { stored.delete(id); },
  updateSessionIfPresent: async (
    id: string,
    update: (session: StoredSessionRecord) => StoredSessionRecord
  ) => {
    const current = stored.get(id);
    if (!current) return null;
    const next = update(current);
    stored.set(id, next);
    return next;
  },
}));

describe('session sliding expiry', () => {
  beforeEach(() => {
    process.env.SESSION_SECRET = 'x'.repeat(32);
    cookieJar.clear();
    stored.clear();
    cookieStore.set.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  it('keeps an active session alive past 30 days and expires an idle one', async () => {
    const { createSession, getSession } = await import('../session');
    await createSession('user@example.com', 'user@example.com');

    for (let day = 0; day < 60; day += 20) {
      vi.advanceTimersByTime(20 * DAY);
      expect(await getSession()).not.toBeNull();
    }

    vi.advanceTimersByTime(31 * DAY);
    expect(await getSession()).toBeNull();
  });

  it('does not restore a session logged out while it was being renewed', async () => {
    const { createSession, getSession } = await import('../session');
    await createSession('user@example.com', 'user@example.com');
    vi.advanceTimersByTime(2 * DAY);

    onSessionLookup = () => stored.clear();

    await expect(getSession()).resolves.toBeNull();
    expect(stored.size).toBe(0);
  });

  it('does not rewrite the session more than once a day', async () => {
    const { createSession, getSession } = await import('../session');
    await createSession('user@example.com', 'user@example.com');
    cookieStore.set.mockClear();

    vi.advanceTimersByTime(DAY / 2);
    await getSession();
    expect(cookieStore.set).not.toHaveBeenCalled();

    vi.advanceTimersByTime(DAY);
    await getSession();
    expect(cookieStore.set).toHaveBeenCalledTimes(1);
  });
});
