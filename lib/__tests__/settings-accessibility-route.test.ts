import fs from 'node:fs/promises';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR || '/tmp'}/homemail-accessibility-route-${process.pid}-${Date.now()}`;
  process.env.DATA_DIR = dataDir;
  return { dataDir, getSession: vi.fn() };
});

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({ getMailProviderForAccount: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { GET, POST } from '@/app/api/settings/route';

const accountId = 'accessibility@example.test';

function request(method: string, body?: unknown) {
  return new NextRequest('https://app.example.test/api/settings', {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('/api/settings accessibility preferences', () => {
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

  it('persists all accessibility fields and restores them on read', async () => {
    const accessibility = {
      fontSize: 20,
      highContrast: true,
      reducedMotion: true,
      screenReaderMode: true,
    };

    const saved = await POST(request('POST', { accessibility }));
    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toMatchObject({ accessibility });

    const loaded = await GET(request('GET'));
    expect(loaded.status).toBe(200);
    await expect(loaded.json()).resolves.toMatchObject({ accessibility });
  });

  it('merges a partial accessibility update into stored values', async () => {
    await POST(
      request('POST', {
        accessibility: { fontSize: 18, highContrast: true, reducedMotion: true },
      })
    );

    const updated = await POST(request('POST', { accessibility: { fontSize: 22 } }));
    expect(updated.status).toBe(200);
    await expect(updated.json()).resolves.toMatchObject({
      accessibility: { fontSize: 22, highContrast: true, reducedMotion: true },
    });
  });

  it('rejects a font size outside the supported range', async () => {
    const response = await POST(request('POST', { accessibility: { fontSize: 80 } }));

    expect(response.status).toBe(400);
  });
});
