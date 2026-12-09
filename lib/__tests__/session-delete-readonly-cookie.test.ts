import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';

const mocks = vi.hoisted(() => {
  // DATA_DIR and SESSION_SECRET are read at import time by lib/storage and
  // lib/session, so they must be set before either module loads.
  const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-session-readonly-${process.pid}-${Date.now()}`;
  process.env.DATA_DIR = dataDir;
  process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';

  return {
    dataDir,
    readOnly: false,
    values: new Map<string, string>(),
  };
});

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = mocks.values.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set: (name: string, value: string) => {
      // Server Components and Server Actions render with a read-only store.
      if (mocks.readOnly) {
        throw new Error('Cookies can only be modified in a Server Action or Route Handler');
      }
      mocks.values.set(name, value);
    },
    delete: (name: string) => {
      if (mocks.readOnly) {
        throw new Error('Cookies can only be modified in a Server Action or Route Handler');
      }
      mocks.values.delete(name);
    },
  }),
}));

describe('deleteSession with a read-only cookie store', () => {
  afterAll(async () => {
    await fs.rm(mocks.dataDir, { recursive: true, force: true });
  });

  it('removes the stored session instead of throwing', async () => {
    const session = await import('../session');
    const storage = await import('../storage');

    await session.createSession('user@example.test', 'user@example.test');
    const cookieValue = mocks.values.get('mail_session');
    expect(cookieValue).toBeTruthy();

    mocks.readOnly = true;

    await expect(session.deleteSession()).resolves.toBeUndefined();

    mocks.readOnly = false;

    // The cleared cookie cannot be written, so the stored record is what keeps
    // the signed-out browser signed out.
    expect(await storage.getSessionByCookie(cookieValue as string)).toBeNull();
    expect(await session.getSession()).toBeNull();
  });
});
