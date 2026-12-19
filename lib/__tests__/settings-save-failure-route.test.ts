import fs from 'node:fs/promises';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-settings-route-${process.pid}-${Date.now()}`;
  process.env.DATA_DIR = dataDir;
  process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  return {
    dataDir,
    getSession: vi.fn(),
    failSave: false,
  };
});

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({ getMailProviderForAccount: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/settings-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settings-store')>();
  return {
    ...actual,
    updateAccountSettings: vi.fn(async (accountId: string, update: (current: Record<string, any>) => Record<string, any>) => {
      if (mocks.failSave) {
        throw new Error('disk full');
      }
      return actual.updateAccountSettings(accountId, update);
    }),
  };
});

import { GET, POST } from '@/app/api/settings/route';
import { getAccountSettings, setAccountSettings } from '@/lib/settings-store';

const accountId = 'user@example.test';

function request(method: string, body?: unknown) {
  return new NextRequest('https://app.example.test/api/settings', {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('POST /api/settings when saving fails', () => {
  beforeAll(async () => {
    await fs.mkdir(mocks.dataDir, { recursive: true });
    await setAccountSettings(accountId, { theme: 'light', signature: 'old', signature2: 'old' });
  });

  beforeEach(() => {
    mocks.failSave = false;
    mocks.getSession.mockResolvedValue({ accountId, email: accountId });
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await fs.rm(mocks.dataDir, { recursive: true, force: true });
  });

  it('returns an error instead of the unsaved value and keeps the old settings', async () => {
    await setAccountSettings(accountId, { theme: 'light', signature: 'old', signature2: 'old' });
    mocks.failSave = true;

    const response = await POST(request('POST', { theme: 'dark' }));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });

    await expect(getAccountSettings(accountId)).resolves.toMatchObject({
      theme: 'light',
      signature: 'old',
    });

    const getResponse = await GET(request('GET'));
    expect(getResponse.status).toBe(200);
    expect(await getResponse.json()).toMatchObject({ theme: 'light', signature: 'old' });
  });

  it('clears a stored custom theme when the client sends null', async () => {
    await setAccountSettings(accountId, {
      theme: 'light',
      customTheme: { name: 'sage', colors: { primary: '#589d6f' } },
    });

    const response = await POST(request('POST', { theme: 'dark', customTheme: null }));

    expect(response.status).toBe(200);
    const body = (await response.json()) as { customTheme?: unknown };
    expect(body.customTheme).toBeUndefined();
    await expect(getAccountSettings(accountId)).resolves.toMatchObject({
      theme: 'dark',
      customTheme: undefined,
    });
  });
});
