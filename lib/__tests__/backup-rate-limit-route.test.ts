import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { GET, POST } from '@/app/api/backup/route';

/**
 * Builds an empty restore request.
 *
 * Returns:
 *   A multipart restore request.
 */
function restoreRequest(): NextRequest {
  return new NextRequest('https://app.example.test/api/backup', {
    method: 'POST',
    body: new FormData(),
  });
}

describe('POST /api/backup rate limit', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 9, resetAt: 0 });
  });

  it('refuses a restore over the backup limit before reading the archive', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const request = restoreRequest();

    const response = await POST(request);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('account-1:unknown', 'backup', request, 'unknown');
  });

  it('rate limits creating a backup before reading account data', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const request = new NextRequest('https://app.example.test/api/backup');

    const response = await GET(request);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      'account-1:unknown',
      'backup',
      request,
      'unknown'
    );
  });

  it('rejects a restore declared above the upload limit before reading form data', async () => {
    const formData = vi.fn();
    const request = {
      url: 'https://app.example.test/api/backup',
      headers: new Headers({
        'content-type': 'multipart/form-data; boundary=test',
        'content-length': '999999999',
      }),
      body: null,
      formData,
    } as unknown as NextRequest;

    const response = await POST(request);

    expect(response.status).toBe(413);
    expect(formData).not.toHaveBeenCalled();
  });

  it('stops reading an oversized restore stream without content length', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let chunksPulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const formData = vi.fn();
    const request = {
      url: 'https://app.example.test/api/backup',
      headers: new Headers({ 'content-type': 'multipart/form-data; boundary=test' }),
      body,
      formData,
    } as unknown as NextRequest;

    const response = await POST(request);

    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(14);
    expect(formData).not.toHaveBeenCalled();
  });
});
