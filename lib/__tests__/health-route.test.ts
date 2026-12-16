/**
 * Public contract of GET /api/health.
 *
 * Unauthenticated probes only get readiness, while authenticated callers keep
 * the detailed view and alerts. Parallel probes must not lose the shared
 * storage writability check to a temp-file race.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  startAutoSortDaemon: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/auto-sort-daemon', () => ({
  startAutoSortDaemon: mocks.startAutoSortDaemon,
}));

function request(query: string = '') {
  return new NextRequest(`https://app.example.test/api/health${query}`);
}

describe('GET /api/health', () => {
  let dataDir: string;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-health-route-'));
    process.env.DATA_DIR = dataDir;
    originalFetch = globalThis.fetch;
    vi.resetModules();
    mocks.getSession.mockResolvedValue(null);
    mocks.startAutoSortDaemon.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    delete process.env.DATA_DIR;
    delete process.env.STALWART_BASE_URL;
    await fs.rm(dataDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('returns only status and timestamp to an unauthenticated detailed alerts request', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED stalwart.internal:8080'));
    process.env.STALWART_BASE_URL = 'http://stalwart.internal:8080';

    const route = await import('@/app/api/health/route');
    const response = await route.GET(request('?detailed=true&alerts=true'));
    const body = await response.json();

    expect(Object.keys(body).sort()).toEqual(['status', 'timestamp']);
    expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
    expect(body).not.toHaveProperty('security');
    expect(body).not.toHaveProperty('system');
  });

  it('keeps detailed telemetry and alerts for an authenticated caller', async () => {
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    process.env.STALWART_BASE_URL = 'http://stalwart.internal:8080';

    const route = await import('@/app/api/health/route');
    const response = await route.GET(request('?detailed=true&alerts=true'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toHaveProperty('system.memory');
    expect(body).toHaveProperty('security.recentEvents');
    expect(Array.isArray(body.alerts)).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not fail concurrent probes on the storage temp file', async () => {
    const route = await import('@/app/api/health/route');
    const responses = await Promise.all(
      Array.from({ length: 30 }, () => route.GET(request('?mail=false')))
    );

    expect(responses.map((response) => response.status)).toEqual(
      Array.from({ length: 30 }, () => 200)
    );
    const leftovers = (await fs.readdir(dataDir)).filter((name) =>
      name.startsWith('.health-check')
    );
    expect(leftovers).toEqual([]);
  });
});
