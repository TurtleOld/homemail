import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('filter job queue storage', () => {
  let root: string;
  let dataDir: string;
  let legacyJobsFile: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-filter-jobs-test-'));
    dataDir = path.join(root, 'storage');
    legacyJobsFile = path.join(root, 'data', 'filter-jobs.json');
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.resetModules();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  async function readStoredJobs(): Promise<Array<{ id: string }>> {
    const { readStorage } = await import('@/lib/storage');
    return readStorage<Array<{ id: string }>>('filter-jobs', []);
  }

  async function slotUpdatedAt(key: string): Promise<number> {
    const { runStorageRead } = await import('@/lib/database');
    return runStorageRead((db) => {
      const row = db.prepare('SELECT updated_at FROM storage_slots WHERE key = ?').get(key) as
        | { updated_at: number }
        | undefined;
      return row?.updated_at ?? 0;
    });
  }

  it('queues both jobs when requests arrive concurrently', async () => {
    const { addJob } = await import('@/lib/filter-job-queue');

    const [first, second] = await Promise.all([
      addJob('account-1', 'rule-1'),
      addJob('account-2', 'rule-2'),
    ]);

    const stored = await readStoredJobs();
    expect(stored.map((job) => job.id).sort()).toEqual([first.id, second.id].sort());
  });

  it('upserts a job without dropping one queued meanwhile', async () => {
    const { addJob, updateJob, getPendingJobs } = await import('@/lib/filter-job-queue');
    const queued = await addJob('account-1', 'rule-1');

    await Promise.all([
      updateJob(queued.id, { status: 'processing' }),
      addJob('account-1', 'rule-2'),
    ]);

    const pending = await getPendingJobs();
    expect(pending.map((job) => job.ruleId)).toEqual(['rule-2']);
  });

  it('claims each pending job exactly once', async () => {
    const { addJob, claimNextPendingJob } = await import('@/lib/filter-job-queue');
    const queued = await addJob('account-1', 'rule-1');

    const claimed = (await Promise.all([claimNextPendingJob(), claimNextPendingJob()])).filter(Boolean);

    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ id: queued.id, status: 'processing' });
  });

  it('skips a deferred job so jobs of other accounts run immediately', async () => {
    const { addJob, updateJob, claimNextPendingJob } = await import('@/lib/filter-job-queue');
    const deferred = await addJob('account-1', 'rule-1');
    const other = await addJob('account-2', 'rule-2');
    const retryAt = Date.now() + 30_000;
    await updateJob(deferred.id, { status: 'pending', nextRetryAt: retryAt });

    const firstClaim = await claimNextPendingJob();
    expect(firstClaim?.id).toBe(other.id);
    expect(await claimNextPendingJob()).toBeUndefined();

    const dueClaim = await claimNextPendingJob(retryAt);
    expect(dueClaim?.id).toBe(deferred.id);
    expect(dueClaim?.nextRetryAt).toBeUndefined();
  });

  it('leaves the queue untouched for an unknown job', async () => {
    const { addJob, updateJob } = await import('@/lib/filter-job-queue');
    await addJob('account-1', 'rule-1');
    const before = await slotUpdatedAt('filter-jobs');

    await updateJob('missing-job', { status: 'completed' });

    expect(await slotUpdatedAt('filter-jobs')).toBe(before);
  });

  it('leaves the queue untouched when there is nothing to clean up', async () => {
    const { addJob, markJobCompleted, cleanupOldJobs } = await import('@/lib/filter-job-queue');
    const queued = await addJob('account-1', 'rule-1');
    await markJobCompleted(queued.id);
    const before = await slotUpdatedAt('filter-jobs');

    await cleanupOldJobs();

    expect(await slotUpdatedAt('filter-jobs')).toBe(before);
  });

  it('picks up a queue left at the pre-DATA_DIR location', async () => {
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    await fs.mkdir(path.dirname(legacyJobsFile), { recursive: true });
    await fs.writeFile(
      legacyJobsFile,
      JSON.stringify([
        {
          id: 'legacy-job',
          accountId: 'account-1',
          ruleId: 'rule-1',
          mode: 'apply',
          status: 'pending',
          createdAt: createdAt.toISOString(),
        },
      ]),
      'utf-8',
    );

    const { getPendingJobs } = await import('@/lib/filter-job-queue');
    const pending = await getPendingJobs();

    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ id: 'legacy-job', createdAt });
    const migrated = await readStoredJobs();
    expect(migrated.map((job) => job.id)).toEqual(['legacy-job']);
    await expect(fs.access(path.join(dataDir, 'filter-jobs.json'))).rejects.toThrow();
  });

  it('throws instead of dropping a queue it cannot read', async () => {
    const corrupt = '[{"id":"job-1"';
    const { runStorageWrite } = await import('@/lib/database');
    await runStorageWrite((db) => {
      db.prepare(
        'INSERT INTO storage_slots (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)',
      ).run('filter-jobs', corrupt, Date.now());
    });

    const { getPendingJobs, addJob } = await import('@/lib/filter-job-queue');

    await expect(getPendingJobs()).rejects.toThrow(/filter-jobs/);
    await expect(addJob('account-1', 'rule-1')).rejects.toThrow(/filter-jobs/);
    const { readStorage } = await import('@/lib/storage');
    await expect(readStorage('filter-jobs', null)).rejects.toThrow(/filter-jobs/);
  });

  it('keeps a legacy queue of the wrong shape in place instead of importing it', async () => {
    await fs.mkdir(path.dirname(legacyJobsFile), { recursive: true });
    await fs.writeFile(legacyJobsFile, '{}', 'utf-8');

    const { getPendingJobs } = await import('@/lib/filter-job-queue');

    await expect(getPendingJobs()).resolves.toEqual([]);
    await expect(fs.readFile(legacyJobsFile, 'utf-8')).resolves.toBe('{}');
    await expect(fs.access(path.join(dataDir, 'filter-jobs.json'))).rejects.toThrow();
  });

  it('returns a job abandoned in processing to the queue once its claim expires', async () => {
    const { addJob, claimNextPendingJob, getPendingJobs, resetStuckProcessingJobs } =
      await import('@/lib/filter-job-queue');
    const queued = await addJob('account-1', 'rule-1');
    const claimed = await claimNextPendingJob();
    const now = new Date();

    const withinLease = await resetStuckProcessingJobs(now, 60_000);
    expect(withinLease).toBe(0);
    expect(await getPendingJobs()).toHaveLength(0);

    const afterLease = await resetStuckProcessingJobs(new Date(now.getTime() + 120_000), 60_000);

    expect(afterLease).toBe(1);
    expect((await getPendingJobs()).map((job) => job.id)).toEqual([queued.id]);
    expect(claimed?.status).toBe('processing');
  });

  it('leaves the queue untouched when no claim has expired', async () => {
    const { addJob, claimNextPendingJob, resetStuckProcessingJobs } = await import('@/lib/filter-job-queue');
    await addJob('account-1', 'rule-1');
    await claimNextPendingJob();
    const before = await slotUpdatedAt('filter-jobs');

    await resetStuckProcessingJobs(new Date(), 60_000);

    expect(await slotUpdatedAt('filter-jobs')).toBe(before);
  });
});
