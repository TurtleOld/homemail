import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StoredSession } from '@/lib/storage';

const liveSession = (sessionId: string): StoredSession => ({
  sessionId,
  accountId: 'account-1',
  email: 'user@example.test',
  expiresAt: Date.now() + 60_000,
  cookieValue: `cookie-${sessionId}`,
});

describe('sessions storage', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-sessions-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('keeps both sessions when two saves run concurrently', async () => {
    const { saveSession, loadSessions } = await import('@/lib/storage');

    await Promise.all([saveSession(liveSession('session-1')), saveSession(liveSession('session-2'))]);

    const sessions = await loadSessions();
    expect([...sessions.keys()].sort()).toEqual(['session-1', 'session-2']);
  });

  it('finds a live session by cookie and ignores expired ones', async () => {
    const { saveSession, getSessionByCookie } = await import('@/lib/storage');
    await saveSession(liveSession('session-1'));
    await saveSession({ ...liveSession('session-dead'), expiresAt: Date.now() - 1_000 });

    await expect(getSessionByCookie('cookie-session-1')).resolves.toMatchObject({
      sessionId: 'session-1',
    });
    await expect(getSessionByCookie('cookie-session-dead')).resolves.toBeNull();
    await expect(getSessionByCookie('missing')).resolves.toBeNull();
  });

  it('keeps both sessions when a read lands while a save is committing', async () => {
    const { saveSession, getSessionByCookie } = await import('@/lib/storage');
    const existing = liveSession('session-1');
    await saveSession(existing);

    const saving = saveSession(liveSession('session-2'));
    const duringSave = await getSessionByCookie(existing.cookieValue);
    await saving;

    expect(duringSave).not.toBeNull();
    const { loadSessions } = await import('@/lib/storage');
    expect([...(await loadSessions()).keys()].sort()).toEqual(['session-1', 'session-2']);
  });

  it('does not resurrect a session another worker deleted', async () => {
    const firstWorker = await import('@/lib/storage');
    await firstWorker.saveSession(liveSession('session-1'));

    vi.resetModules();
    const secondWorker = await import('@/lib/storage');
    await secondWorker.deleteSession('session-1');

    await expect(firstWorker.loadSessions()).resolves.toHaveProperty('size', 0);
  });

  it('drops expired sessions on load and removes them from the table', async () => {
    const { saveSession, loadSessions } = await import('@/lib/storage');
    await saveSession(liveSession('live'));
    await saveSession({ ...liveSession('dead'), expiresAt: Date.now() - 1_000 });

    const sessions = await loadSessions();

    expect([...sessions.keys()]).toEqual(['live']);
    const { runStorageRead } = await import('@/lib/database');
    const count = await runStorageRead(
      (db) => (db.prepare('SELECT COUNT(*) AS count FROM sessions').get() as { count: number }).count,
    );
    expect(count).toBe(1);
  });

  it('updates a stored session in place', async () => {
    const original = liveSession('session-1');
    const { saveSession, updateSessionIfPresent, getSessionByCookie } = await import('@/lib/storage');
    await saveSession(original);

    const renewed = await updateSessionIfPresent('session-1', (current) => ({
      ...current,
      expiresAt: current.expiresAt + 1_000,
    }));

    expect(renewed?.expiresAt).toBe(original.expiresAt + 1_000);
    await expect(getSessionByCookie(original.cookieValue)).resolves.toMatchObject({
      expiresAt: original.expiresAt + 1_000,
    });
  });

  it('does not restore a session deleted before it was updated', async () => {
    const { saveSession, deleteSession, updateSessionIfPresent } = await import('@/lib/storage');
    await saveSession(liveSession('session-1'));
    await deleteSession('session-1');

    await expect(
      updateSessionIfPresent('session-1', (current) => ({ ...current, expiresAt: Date.now() + 60_000 })),
    ).resolves.toBeNull();
    await expect(updateSessionIfPresent('missing', (current) => current)).resolves.toBeNull();
  });

  it('counts only live sessions of the requested account', async () => {
    const { saveSession, countAccountSessions } = await import('@/lib/storage');
    await saveSession(liveSession('session-1'));
    await saveSession({ ...liveSession('session-2'), accountId: 'account-2' });
    await saveSession({ ...liveSession('session-3'), expiresAt: Date.now() - 1_000 });

    await expect(countAccountSessions('account-1')).resolves.toBe(1);
    await expect(countAccountSessions('account-2')).resolves.toBe(1);
    await expect(countAccountSessions('account-3')).resolves.toBe(0);
  });

  it('removes expired sessions during periodic cleanup and keeps live ones', async () => {
    const { runStorageRead, runStorageWrite } = await import('@/lib/database');
    const { saveSession, cleanupExpiredSessions } = await import('@/lib/storage');
    await saveSession(liveSession('live'));
    await runStorageWrite((db) => {
      const insert = db.prepare(
        'INSERT INTO sessions (session_id, account_id, email, expires_at, cookie_value) VALUES (?, ?, ?, ?, ?)',
      );
      insert.run('dead-1', 'account-1', 'user@example.test', Date.now() - 1_000, 'cookie-dead-1');
      insert.run('dead-2', 'account-1', 'user@example.test', Date.now() - 2_000, 'cookie-dead-2');
    });

    await cleanupExpiredSessions();

    const ids = await runStorageRead((db) =>
      (db.prepare('SELECT session_id FROM sessions ORDER BY session_id').all() as Array<{
        session_id: string;
      }>).map((row) => row.session_id),
    );
    expect(ids).toEqual(['live']);
  });

  it('persists sessions in homemail.db instead of sessions.json', async () => {
    const { saveSession } = await import('@/lib/storage');
    await saveSession(liveSession('session-1'));

    const entries = await fs.readdir(dataDir);
    expect(entries).toContain('homemail.db');
    expect(entries).not.toContain('sessions.json');
    expect(entries.filter((entry) => entry.endsWith('.lock'))).toEqual([]);
  });
});
