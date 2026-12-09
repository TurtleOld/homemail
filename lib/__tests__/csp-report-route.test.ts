/**
 * Regression tests for the CSP report flood reported in #160: reports are
 * rate limited per IP and oversized bodies are buffered no further.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  logCspViolation: vi.fn(),
}));

vi.mock('@/lib/security-logger', () => ({
  SecurityLogger: { logCspViolation: mocks.logCspViolation },
}));

import { POST } from '@/app/api/csp-report/route';

function reportRequest(ip: string, body: string = JSON.stringify({
  'csp-report': { 'blocked-uri': 'https://evil.test/x.js', 'violated-directive': 'script-src' },
})): NextRequest {
  return new NextRequest('https://app.example.test/api/csp-report', {
    method: 'POST',
    headers: { 'content-type': 'application/csp-report', 'x-real-ip': ip },
    body,
  });
}

describe('csp report route', () => {
  beforeEach(() => {
    mocks.logCspViolation.mockReset();
  });

  it('logs a violation as csp_violation', async () => {
    const response = await POST(reportRequest('203.0.113.10'));

    expect(response.status).toBe(204);
    expect(mocks.logCspViolation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ blockedUri: 'https://evil.test/x.js' }),
    );
  });

  it('drops bodies larger than 8 KiB without logging them', async () => {
    const response = await POST(reportRequest(
      '203.0.113.11',
      JSON.stringify({ 'csp-report': { 'blocked-uri': 'x'.repeat(9 * 1024) } }),
    ));

    expect(response.status).toBe(204);
    expect(mocks.logCspViolation).not.toHaveBeenCalled();
  });

  it('rate limits a single IP', async () => {
    for (let i = 0; i < 60; i += 1) {
      await POST(reportRequest('203.0.113.12'));
    }

    expect(mocks.logCspViolation.mock.calls.length).toBeLessThan(60);
  });
});
