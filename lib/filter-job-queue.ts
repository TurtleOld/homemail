import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  fileVersion,
  readStorage,
  storageFilePath,
  withStorageLock,
  writeStorage,
  StorageReadError,
} from '@/lib/storage';
import type { FilterGroup } from '@/lib/types';

/** Storage key; resolves to `filter-jobs.json` inside DATA_DIR. */
const JOBS_STORAGE_KEY = 'filter-jobs';

/** Canonical file the storage slot lives in. */
const JOBS_FILE = storageFilePath(JOBS_STORAGE_KEY);

/** Location the queue used before it honoured DATA_DIR. */
const LEGACY_JOBS_FILE = path.join(process.cwd(), 'data', 'filter-jobs.json');

export type FilterJob = {
  id: string;
  accountId: string;
  // Real apply jobs reference a saved rule by id. Preview jobs ("Check matches"
  // for a draft that may not be saved yet) carry the conditions inline instead,
  // and ruleId is left undefined.
  ruleId?: string;
  mode: 'apply' | 'preview';
  previewConditions?: FilterGroup;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  createdAt: Date;
  startedAt?: Date;
  completedAt?: Date;
  error?: string;
  progress?: {
    processed: number;
    total: number;
  };
  // Preview-only: count of messages that matched. Never a list of message IDs.
  matchedCount?: number;
  // Epoch milliseconds before which a deferred pending job must not be claimed.
  nextRetryAt?: number;
};

let legacyMigration: Promise<void> | null = null;

/**
 * How long a `processing` job is trusted without a newer result.
 *
 * The lease outlasts the slowest apply run, so a job another worker is still
 * scanning keeps its claim and is not applied a second time.
 */
const PROCESSING_LEASE_MS = 30 * 60 * 1000;

/**
 * Read the job list from the storage slot.
 *
 * Returns:
 *   Queued jobs in file order; empty when nothing has been queued yet.
 *
 * Raises:
 *   StorageReadError: The slot exists but cannot be read or parsed.
 */
async function loadJobs(): Promise<FilterJob[]> {
  const stored = await readStorage<FilterJob[]>(JOBS_STORAGE_KEY, []);
  return stored.map((job) => ({
    ...job,
    createdAt: new Date(job.createdAt),
    startedAt: job.startedAt ? new Date(job.startedAt) : undefined,
    completedAt: job.completedAt ? new Date(job.completedAt) : undefined,
  }));
}

async function saveJobs(jobs: FilterJob[]): Promise<void> {
  await writeStorage(JOBS_STORAGE_KEY, jobs);
}

/**
 * Read a queue file left at the pre-DATA_DIR location.
 *
 * Returns:
 *   The legacy jobs, or null when the file does not exist.
 *
 * Raises:
 *   StorageReadError: The file exists but cannot be read, is not valid JSON,
 *     or is not a job list. Skipping it would let the migration start an empty
 *     queue while the stored jobs sit unread next to it.
 */
async function readLegacyJobs(): Promise<FilterJob[] | null> {
  let data: string;
  try {
    data = await readFile(LEGACY_JOBS_FILE, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    throw new StorageReadError('legacy-filter-jobs', code);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new StorageReadError('legacy-filter-jobs', 'INVALID_JSON');
  }

  if (!Array.isArray(parsed)) {
    throw new StorageReadError('legacy-filter-jobs', 'INVALID_FORMAT');
  }

  return parsed as FilterJob[];
}

/**
 * Copy a queue left at the pre-DATA_DIR location into the storage slot.
 *
 * Returns without taking the lock when both paths are the same file or the
 * slot already exists; the check is repeated inside the lock, so two
 * processes starting together cannot copy the same legacy jobs twice, and jobs
 * queued meanwhile are not replaced.
 */
async function migrateLegacyJobs(): Promise<void> {
  if (path.resolve(LEGACY_JOBS_FILE) === JOBS_FILE) {
    return;
  }

  if ((await fileVersion(JOBS_FILE)) !== '') {
    return;
  }

  const legacy = await readLegacyJobs();
  if (!legacy) {
    return;
  }

  await withStorageLock(JOBS_STORAGE_KEY, async () => {
    if ((await fileVersion(JOBS_FILE)) !== '') {
      return;
    }
    await saveJobs(legacy);
  });
}

/**
 * Run the legacy copy at most once per process.
 *
 * A failed attempt is retried by the next call instead of being remembered.
 */
async function ensureLegacyJobsMigrated(): Promise<void> {
  legacyMigration ??= migrateLegacyJobs().catch((error) => {
    legacyMigration = null;
    throw error;
  });
  await legacyMigration;
}

/**
 * Read the queue for a caller outside the storage lock.
 *
 * Returns:
 *   Queued jobs in file order.
 */
async function readJobs(): Promise<FilterJob[]> {
  await ensureLegacyJobsMigrated();
  return loadJobs();
}

/**
 * Apply a change to the job list in one locked read-modify-write cycle.
 *
 * The list is re-read inside the lock: another worker may have queued or
 * updated a job since this process last looked, and writing a stale copy would
 * drop it.
 *
 * Args:
 *   mutate: Changes the list in place and returns a result, or returns
 *     undefined to leave the file untouched.
 *
 * Returns:
 *   The mutator's result, or undefined when the file was left untouched.
 */
async function mutateJobs<T>(mutate: (jobs: FilterJob[]) => T | undefined): Promise<T | undefined> {
  await ensureLegacyJobsMigrated();

  return withStorageLock(JOBS_STORAGE_KEY, async () => {
    const jobs = await loadJobs();
    const result = mutate(jobs);
    if (result === undefined) {
      return undefined;
    }

    await saveJobs(jobs);
    return result;
  });
}

function createJobId(): string {
  return `job_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
}

export async function addJob(accountId: string, ruleId: string): Promise<FilterJob> {
  const job: FilterJob = {
    id: createJobId(),
    accountId,
    ruleId,
    mode: 'apply',
    status: 'pending',
    createdAt: new Date(),
  };

  await mutateJobs((jobs) => {
    jobs.push(job);
    return job;
  });

  console.log('[filter-job-queue] Added job:', { jobId: job.id, accountId, ruleId });
  return job;
}

export async function addPreviewJob(accountId: string, conditions: FilterGroup): Promise<FilterJob> {
  const job: FilterJob = {
    id: createJobId(),
    accountId,
    mode: 'preview',
    previewConditions: conditions,
    status: 'pending',
    createdAt: new Date(),
  };

  await mutateJobs((jobs) => {
    jobs.push(job);
    return job;
  });

  console.log('[filter-job-queue] Added preview job:', { jobId: job.id, accountId });
  return job;
}

export async function getJob(jobId: string): Promise<FilterJob | undefined> {
  const jobs = await readJobs();
  return jobs.find((job) => job.id === jobId);
}

export async function getLatestJobForRule(accountId: string, ruleId: string): Promise<FilterJob | undefined> {
  const jobs = await readJobs();
  const matching = jobs.filter((job) => job.accountId === accountId && job.ruleId === ruleId && job.mode === 'apply');
  matching.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return matching[0];
}

export async function getPendingJobs(): Promise<FilterJob[]> {
  const jobs = await readJobs();
  return jobs.filter((job) => job.status === 'pending');
}

export async function getActiveJobs(): Promise<FilterJob[]> {
  const jobs = await readJobs();
  return jobs.filter((job) => job.status === 'pending' || job.status === 'processing');
}

/**
 * Take the oldest pending job and mark it as processing in one transaction.
 *
 * Selecting and claiming share the lock, so two workers polling the queue
 * cannot both pick the same job and apply a rule twice.
 *
 * Returns:
 *   The claimed job in `processing` state, or undefined when nothing is
 *   pending.
 */
export async function claimNextPendingJob(now: number = Date.now()): Promise<FilterJob | undefined> {
  return mutateJobs((jobs) => {
    const index = jobs.findIndex(
      (job) =>
        job.status === 'pending' && (job.nextRetryAt === undefined || job.nextRetryAt <= now)
    );
    if (index === -1) {
      return undefined;
    }

    const claimed: FilterJob = {
      ...jobs[index],
      status: 'processing',
      startedAt: new Date(now),
    };
    delete claimed.nextRetryAt;
    jobs[index] = claimed;
    return claimed;
  });
}

/**
 * Returns jobs abandoned in `processing` back to the queue.
 *
 * A process that died while scanning leaves its job `processing` for ever, and
 * the queue only ever claims `pending` jobs. Only claims older than the lease
 * are touched, so a job another worker is still running keeps its claim.
 *
 * Args:
 *   now: Time used to age the claims.
 *   leaseMs: How long a claim is trusted without a newer result.
 *
 * Returns:
 *   Number of jobs returned to `pending`.
 */
export async function resetStuckProcessingJobs(
  now: Date = new Date(),
  leaseMs: number = PROCESSING_LEASE_MS
): Promise<number> {
  const reset = await mutateJobs((jobs) => {
    let count = 0;

    for (const job of jobs) {
      if (job.status !== 'processing') {
        continue;
      }

      const startedAt = job.startedAt ? new Date(job.startedAt).getTime() : 0;
      if (now.getTime() - startedAt < leaseMs) {
        continue;
      }

      job.status = 'pending';
      delete job.startedAt;
      count++;
    }

    return count === 0 ? undefined : count;
  });

  return reset ?? 0;
}

export async function updateJob(jobId: string, updates: Partial<FilterJob>): Promise<void> {
  const updated = await mutateJobs((jobs) => {
    const index = jobs.findIndex((job) => job.id === jobId);
    if (index === -1) {
      return undefined;
    }

    jobs[index] = {
      ...jobs[index],
      ...updates,
    };
    return true;
  });

  if (updated === undefined) {
    console.error('[filter-job-queue] Job not found:', jobId);
    return;
  }

  console.log('[filter-job-queue] Updated job:', { jobId, updates });
}

export async function markJobCompleted(
  jobId: string,
  progress?: { processed: number; total: number },
  matchedCount?: number
): Promise<void> {
  await updateJob(jobId, {
    status: 'completed',
    completedAt: new Date(),
    progress,
    ...(matchedCount !== undefined ? { matchedCount } : {}),
  });
}

export async function markJobFailed(jobId: string, error: string): Promise<void> {
  await updateJob(jobId, {
    status: 'failed',
    completedAt: new Date(),
    error,
  });
}

export async function cleanupOldJobs(maxAgeMs: number = 7 * 24 * 60 * 60 * 1000): Promise<void> {
  const removed = await mutateJobs((jobs) => {
    const now = Date.now();
    const kept = jobs.filter((job) => {
      if (job.status === 'pending' || job.status === 'processing') {
        return true; // Keep pending/processing jobs
      }

      const completedAt = job.completedAt ? new Date(job.completedAt).getTime() : 0;
      return now - completedAt < maxAgeMs;
    });

    const removedCount = jobs.length - kept.length;
    if (removedCount === 0) {
      return undefined;
    }

    jobs.splice(0, jobs.length, ...kept);
    return removedCount;
  });

  if (removed) {
    console.log(`[filter-job-queue] Cleaned up ${removed} old jobs`);
  }
}
