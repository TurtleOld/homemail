/**
 * The OAuth state slot is shared by every worker process, so its
 * read-modify-write cycles have to be serialized in one SQLite transaction.
 * What these tests pin down: concurrent sign-ins do not lose each other's
 * state, a state is claimed exactly once, and no temp or lock file is left
 * behind.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('OAuth state store', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-oauth-states-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('keeps every state when sign-ins start concurrently', async () => {
    const { storeOAuthState, consumeOAuthState } = await import('@/lib/oauth-state-store');
    const states = ['state-1', 'state-2', 'state-3', 'state-4', 'state-5', 'state-6', 'state-7', 'state-8'];

    await Promise.all(states.map((state) => storeOAuthState(state, `verifier-${state}`)));

    for (const state of states) {
      await expect(consumeOAuthState(state)).resolves.toMatchObject({
        codeVerifier: `verifier-${state}`,
      });
    }
  });

  it('keeps a state stored while another state is being consumed', async () => {
    const { storeOAuthState, consumeOAuthState } = await import('@/lib/oauth-state-store');
    await storeOAuthState('state-existing', 'verifier-existing');

    await Promise.all([
      storeOAuthState('state-first', 'verifier-first'),
      consumeOAuthState('state-existing'),
      storeOAuthState('state-second', 'verifier-second'),
    ]);

    await expect(consumeOAuthState('state-first')).resolves.toMatchObject({
      codeVerifier: 'verifier-first',
    });
    await expect(consumeOAuthState('state-second')).resolves.toMatchObject({
      codeVerifier: 'verifier-second',
    });
  });

  it('claims a state for exactly one of two concurrent callbacks', async () => {
    const { storeOAuthState, consumeOAuthState } = await import('@/lib/oauth-state-store');
    await storeOAuthState('state-1', 'verifier-1');

    const results = await Promise.all([consumeOAuthState('state-1'), consumeOAuthState('state-1')]);

    expect(results.filter((result) => result !== null)).toHaveLength(1);
  });

  it('reports a consumed state as recently consumed', async () => {
    const { storeOAuthState, consumeOAuthState, isStateRecentlyConsumed } = await import(
      '@/lib/oauth-state-store'
    );
    await storeOAuthState('state-1', 'verifier-1');

    await expect(isStateRecentlyConsumed('state-1')).resolves.toBe(false);
    await consumeOAuthState('state-1');

    await expect(isStateRecentlyConsumed('state-1')).resolves.toBe(true);
  });

  it('records the redirect destination with the state', async () => {
    const { storeOAuthState, consumeOAuthState } = await import('@/lib/oauth-state-store');
    await storeOAuthState('state-1', 'verifier-1', '/ru/settings');

    await expect(consumeOAuthState('state-1')).resolves.toEqual({
      codeVerifier: 'verifier-1',
      redirectTo: '/ru/settings',
    });
  });

  it('leaves no temp or lock file behind after concurrent writes', async () => {
    const { storeOAuthState, consumeOAuthState } = await import('@/lib/oauth-state-store');

    await Promise.all([storeOAuthState('state-1', 'verifier-1'), storeOAuthState('state-2', 'verifier-2')]);
    await Promise.all([consumeOAuthState('state-1'), consumeOAuthState('state-2')]);

    const entries = await fs.readdir(dataDir);
    expect(entries.filter((entry) => entry.includes('.tmp.'))).toEqual([]);
    expect(entries.filter((entry) => entry.endsWith('.lock'))).toEqual([]);
    expect(entries).toContain('homemail.db');
    expect(entries).not.toContain('oauth-states.json');
  });

  it('stores the states encrypted in the oauth-states slot', async () => {
    const { storeOAuthState, consumeOAuthState } = await import('@/lib/oauth-state-store');

    await storeOAuthState('state-1', 'verifier-1');

    const { readEncryptedStorage } = await import('@/lib/storage');
    await expect(readEncryptedStorage('oauth-states', {})).resolves.toMatchObject({
      'state-1': { codeVerifier: 'verifier-1' },
    });
    await expect(consumeOAuthState('state-1')).resolves.toMatchObject({
      codeVerifier: 'verifier-1',
    });
  });

  it('does not keep the process alive with its cleanup timer', async () => {
    const handles: Array<{ unref: ReturnType<typeof vi.fn> }> = [];
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => {
      const handle = { unref: vi.fn() };
      handles.push(handle);
      return handle as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval);

    try {
      vi.resetModules();
      await import('@/lib/oauth-state-store');
      expect(handles.length).toBeGreaterThan(0);
      for (const handle of handles) {
        expect(handle.unref).toHaveBeenCalled();
      }
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it('prunes expired states on cleanup', async () => {
    const { writeEncryptedStorage } = await import('@/lib/storage');
    await writeEncryptedStorage('oauth-states', {
      'state-expired': {
        state: 'state-expired',
        codeVerifier: 'verifier-expired',
        createdAt: Date.now() - 60_000,
        expiresAt: Date.now() - 1_000,
      },
      'state-live': {
        state: 'state-live',
        codeVerifier: 'verifier-live',
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
    });

    const { cleanupExpiredStates, consumeOAuthState } = await import('@/lib/oauth-state-store');
    await cleanupExpiredStates();

    await expect(consumeOAuthState('state-live')).resolves.toMatchObject({
      codeVerifier: 'verifier-live',
    });
    await expect(consumeOAuthState('state-expired')).resolves.toBeNull();
    const { readEncryptedStorage } = await import('@/lib/storage');
    const stored = await readEncryptedStorage<Record<string, unknown>>('oauth-states', {});
    expect(Object.keys(stored)).toEqual(['state-live']);
  });
});
