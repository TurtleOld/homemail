import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getJob: vi.fn(),
  getLatestJobForRule: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/filter-job-queue', () => ({
  getJob: mocks.getJob,
  getLatestJobForRule: mocks.getLatestJobForRule,
}));

import { GET } from '@/app/api/mail/filters/rules/jobs/route';

const rawJob = {
  id: 'job-1',
  accountId: 'account-1',
  ruleId: 'rule-1',
  mode: 'apply',
  status: 'failed',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  completedAt: new Date('2026-01-01T00:01:00Z'),
  error: 'connect ECONNREFUSED http://stalwart-internal:8080',
};

describe('GET /api/mail/filters/rules/jobs error sanitization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.getJob.mockResolvedValue(rawJob);
    mocks.getLatestJobForRule.mockResolvedValue(rawJob);
  });

  it('replaces a stored job error in the jobId branch', async () => {
    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/filters/rules/jobs?jobId=job-1')
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.id).toBe('job-1');
    expect(body.error).toBe('Failed to process filter job');
    expect(JSON.stringify(body)).not.toContain('stalwart-internal');
  });

  it('replaces a stored job error in the ruleId branch', async () => {
    const response = await GET(
      new NextRequest('https://app.example.test/api/mail/filters/rules/jobs?ruleId=rule-1')
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.id).toBe('job-1');
    expect(body.error).toBe('Failed to process filter job');
    expect(JSON.stringify(body)).not.toContain('stalwart-internal');
  });
});
