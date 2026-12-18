import fs from 'node:fs/promises';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-undo-send-route-${process.pid}-${Date.now()}`;
  process.env.DATA_DIR = dataDir;
  process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  return { dataDir, getSession: vi.fn() };
});

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({ getMailProviderForAccount: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { GET, POST } from '@/app/api/settings/route';

const accountId = 'undo-send@example.test';

function request(method: string, body?: unknown) {
  return new NextRequest('https://app.example.test/api/settings', {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('/api/settings undo send window', () => {
  beforeAll(async () => {
    await fs.mkdir(mocks.dataDir, { recursive: true });
  });

  beforeEach(() => {
    mocks.getSession.mockResolvedValue({ accountId, email: accountId });
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await fs.rm(mocks.dataDir, { recursive: true, force: true });
  });

  it.each([0, 5, 10, 15])('persists an undo window of %i seconds', async (undoSendSeconds) => {
    const saved = await POST(request('POST', { undoSendSeconds }));
    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toMatchObject({ undoSendSeconds });

    const loaded = await GET(request('GET'));
    await expect(loaded.json()).resolves.toMatchObject({ undoSendSeconds });
  });

  it('rejects an unsupported undo window', async () => {
    const response = await POST(request('POST', { undoSendSeconds: 7 }));
    expect(response.status).toBe(400);
  });
});
