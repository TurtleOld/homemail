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
  let sessionsFile: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-sessions-test-'));
    sessionsFile = path.join(dataDir, 'sessions.json');
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('shares one read between concurrent callers instead of exposing a half-loaded cache', async () => {
    await fs.writeFile(sessionsFile, JSON.stringify({ 'session-1': liveSession('session-1') }), 'utf-8');

    const realReadFile = fs.readFile.bind(fs);
    let openRead!: () => void;
    let releaseRead!: () => void;
    const readOpened = new Promise<void>((resolve) => {
      openRead = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
      openRead();
      await readGate;
      return (realReadFile as (...params: typeof args) => Promise<string>)(...args);
    });

    const { loadSessions } = await import('@/lib/storage');
    const first = loadSessions();
    const second = loadSessions();
    await readOpened;
    releaseRead();

    const [firstSessions, secondSessions] = await Promise.all([first, second]);

    expect(firstSessions.get('session-1')).toBeDefined();
    expect(secondSessions.get('session-1')).toBeDefined();
  });

  it('keeps both sessions when a read lands while a save is committing', async () => {
    const existing = liveSession('session-1');
    await fs.writeFile(sessionsFile, JSON.stringify({ 'session-1': existing }), 'utf-8');

    // Hold the save at its commit step, then read while it is in flight.
    const realRename = fs.rename.bind(fs);
    let openCommit!: () => void;
    let releaseCommit!: () => void;
    const commitOpened = new Promise<void>((resolve) => {
      openCommit = resolve;
    });
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
      openCommit();
      await commitGate;
      return (realRename as (...params: typeof args) => Promise<void>)(...args);
    });

    const { saveSession, getSessionByCookie } = await import('@/lib/storage');
    const saving = saveSession(liveSession('session-2'));
    await commitOpened;

    const duringSave = await getSessionByCookie(existing.cookieValue);

    releaseCommit();
    await saving;

    expect(duringSave).not.toBeNull();
    const onDisk = JSON.parse(await fs.readFile(sessionsFile, 'utf-8'));
    expect(Object.keys(onDisk).sort()).toEqual(['session-1', 'session-2']);
  });

  it('keeps both sessions when two saves run concurrently', async () => {
    const { saveSession } = await import('@/lib/storage');

    await Promise.all([saveSession(liveSession('session-1')), saveSession(liveSession('session-2'))]);

    const onDisk = JSON.parse(await fs.readFile(sessionsFile, 'utf-8'));
    expect(Object.keys(onDisk).sort()).toEqual(['session-1', 'session-2']);
  });

  it('does not publish a session whose write failed', async () => {
    await fs.writeFile(sessionsFile, JSON.stringify({ 'session-1': liveSession('session-1') }), 'utf-8');
    const { saveSession, loadSessions } = await import('@/lib/storage');
    await loadSessions();

    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk full'));

    await expect(saveSession(liveSession('session-2'))).rejects.toThrow('disk full');

    const sessions = await loadSessions();
    expect([...sessions.keys()]).toEqual(['session-1']);
  });

  it('keeps a successful write when the file cannot be inspected afterwards', async () => {
    const { saveSession, loadSessions } = await import('@/lib/storage');
    await saveSession(liveSession('session-1'));

    const realStat = fs.stat.bind(fs);
    let failStats = true;
    vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
      if (failStats && String(args[0]) === sessionsFile) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return (realStat as (...params: typeof args) => ReturnType<typeof fs.stat>)(...args);
    });

    await expect(saveSession(liveSession('session-2'))).resolves.toBeUndefined();

    failStats = false;
    const sessions = await loadSessions();
    expect([...sessions.keys()].sort()).toEqual(['session-1', 'session-2']);
  });

  it('does not resurrect a session another worker deleted', async () => {
    const firstWorker = await import('@/lib/storage');
    await firstWorker.saveSession(liveSession('session-1'));

    vi.resetModules();
    const secondWorker = await import('@/lib/storage');
    await secondWorker.deleteSession('session-1');

    await expect(firstWorker.loadSessions()).resolves.toHaveProperty('size', 0);
  });

  it('reloads a replacement that kept the old mtime and size', async () => {
    const first = JSON.stringify({ 'session-1': liveSession('session-1') }, null, 2);
    const second = JSON.stringify({ 'session-2': liveSession('session-2') }, null, 2);
    expect(second.length).toBe(first.length);

    // Pinning both versions to one timestamp leaves the inode as the only
    // difference between them.
    const pinned = new Date('2026-01-01T00:00:00Z');
    const { atomicWriteFile, loadSessions } = await import('@/lib/storage');

    await atomicWriteFile(sessionsFile, first);
    await fs.utimes(sessionsFile, pinned, pinned);
    await loadSessions();

    await atomicWriteFile(sessionsFile, second);
    await fs.utimes(sessionsFile, pinned, pinned);

    const sessions = await loadSessions();
    expect([...sessions.keys()]).toEqual(['session-2']);
  });

  it('drops expired sessions on load and from the file', async () => {
    await fs.writeFile(
      sessionsFile,
      JSON.stringify({
        live: liveSession('live'),
        dead: { ...liveSession('dead'), expiresAt: Date.now() - 1_000 },
      }),
      'utf-8'
    );

    const { loadSessions } = await import('@/lib/storage');
    const sessions = await loadSessions();

    expect([...sessions.keys()]).toEqual(['live']);
    const onDisk = JSON.parse(await fs.readFile(sessionsFile, 'utf-8'));
    expect(Object.keys(onDisk)).toEqual(['live']);
  });

  it('updates a stored session in place', async () => {
    const original = liveSession('session-1');
    const { saveSession, updateSessionIfPresent } = await import('@/lib/storage');
    await saveSession(original);

    const renewed = await updateSessionIfPresent('session-1', (current) => ({
      ...current,
      expiresAt: current.expiresAt + 1_000,
    }));

    expect(renewed?.expiresAt).toBe(original.expiresAt + 1_000);
    const onDisk = JSON.parse(await fs.readFile(sessionsFile, 'utf-8'));
    expect(onDisk['session-1'].expiresAt).toBe(original.expiresAt + 1_000);
  });

  it('does not restore a session deleted before it was updated', async () => {
    const { saveSession, deleteSession, updateSessionIfPresent } = await import('@/lib/storage');
    await saveSession(liveSession('session-1'));
    await deleteSession('session-1');

    await expect(
      updateSessionIfPresent('session-1', (current) => ({ ...current, expiresAt: Date.now() + 60_000 }))
    ).resolves.toBeNull();
    await expect(fs.readFile(sessionsFile, 'utf-8')).resolves.toBe('{}');
  });

  it('propagates a stat failure instead of treating the file as absent', async () => {
    await fs.writeFile(sessionsFile, JSON.stringify({ 'session-1': liveSession('session-1') }), 'utf-8');
    const { loadSessions } = await import('@/lib/storage');

    vi.spyOn(fs, 'stat').mockRejectedValue(
      Object.assign(new Error('permission denied'), { code: 'EACCES' })
    );

    await expect(loadSessions()).rejects.toThrow(/sessions\.json/);
  });

  it('throws on a corrupt file instead of reporting no sessions', async () => {
    const corrupt = '{"session-1":';
    await fs.writeFile(sessionsFile, corrupt, 'utf-8');

    const { loadSessions } = await import('@/lib/storage');

    await expect(loadSessions()).rejects.toThrow(/sessions/);
    expect(await fs.readFile(sessionsFile, 'utf-8')).toBe(corrupt);
  });

  it('throws instead of returning an empty map when the file cannot be read', async () => {
    await fs.mkdir(sessionsFile);

    const { loadSessions } = await import('@/lib/storage');

    await expect(loadSessions()).rejects.toThrow(/EISDIR/);
  });
});
