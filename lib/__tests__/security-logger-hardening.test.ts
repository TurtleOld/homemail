import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let logDir: string | undefined;

afterEach(async () => {
  vi.resetModules();
  delete process.env.SECURITY_LOG_DIR;
  delete process.env.TRUST_PROXY;
  if (logDir) await fs.rm(logDir, { recursive: true, force: true });
  logDir = undefined;
});

async function readDailyRecords(dir: string): Promise<Record<string, unknown>[]> {
  const today = new Date().toISOString().split('T')[0];
  const content = await fs.readFile(path.join(dir, `security-${today}.jsonl`), 'utf8');
  return content
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('security logger write-path hardening', () => {
  it('rotates an oversized log file while the process is still young', async () => {
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'security-logs-size-'));
    process.env.SECURITY_LOG_DIR = logDir;
    vi.resetModules();

    const today = new Date().toISOString().split('T')[0];
    const dailyFile = path.join(logDir, `security-${today}.jsonl`);
    await fs.writeFile(dailyFile, '');
    await fs.truncate(dailyFile, 11 * 1024 * 1024);

    const { SecurityLogger } = await import('@/lib/security-logger');
    SecurityLogger.logLoginSuccess(
      new Request('https://app.example.test/api/auth/oauth/callback'),
      'user@example.test',
      'account-1'
    );

    await vi.waitFor(async () => {
      const files = await fs.readdir(logDir as string);
      expect(files.length).toBe(2);
      expect(files.some((name) => name !== `security-${today}.jsonl`)).toBe(true);
    });

    const records = await readDailyRecords(logDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ type: 'login_success', email: 'user@example.test' });
  });

  it('writes concurrent events without losing entries during rotation', async () => {
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'security-logs-concurrent-'));
    process.env.SECURITY_LOG_DIR = logDir;
    vi.resetModules();

    const today = new Date().toISOString().split('T')[0];
    const dailyFile = path.join(logDir, `security-${today}.jsonl`);
    await fs.writeFile(dailyFile, '');
    await fs.truncate(dailyFile, 11 * 1024 * 1024);

    const { SecurityLogger } = await import('@/lib/security-logger');
    for (let index = 0; index < 20; index += 1) {
      SecurityLogger.logLoginSuccess(
        new Request('https://app.example.test/api/auth/oauth/callback'),
        `user-${index}@example.test`,
        'account-1'
      );
    }

    await vi.waitFor(async () => {
      const records = await readDailyRecords(logDir as string);
      expect(records).toHaveLength(20);
    });
  });

  it('prunes old archives to the retention limit after size rotation', async () => {
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'security-logs-prune-'));
    process.env.SECURITY_LOG_DIR = logDir;
    vi.resetModules();

    const today = new Date().toISOString().split('T')[0];
    const dailyFile = path.join(logDir, `security-${today}.jsonl`);
    await fs.writeFile(dailyFile, '');
    await fs.truncate(dailyFile, 11 * 1024 * 1024);
    await fs.utimes(dailyFile, new Date(), new Date());

    for (let index = 1; index <= 12; index += 1) {
      const archive = path.join(logDir, `security-2025-01-${String(index).padStart(2, '0')}.jsonl`);
      await fs.writeFile(archive, '{}\n');
      const old = new Date(2025, 0, index);
      await fs.utimes(archive, old, old);
    }

    const { SecurityLogger } = await import('@/lib/security-logger');
    SecurityLogger.logLoginSuccess(
      new Request('https://app.example.test/api/auth/oauth/callback'),
      'user@example.test',
      'account-1'
    );

    await vi.waitFor(async () => {
      const records = await readDailyRecords(logDir as string);
      expect(records).toHaveLength(1);
    });

    const files = (await fs.readdir(logDir)).filter(
      (name) => name.startsWith('security-') && name.endsWith('.jsonl')
    );
    expect(files.length).toBeLessThanOrEqual(10);
  });

  it('creates the log directory owner-only and the log file owner-only under a permissive umask', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'security-logs-perms-'));
    logDir = path.join(root, 'security-logs');
    process.env.SECURITY_LOG_DIR = logDir;
    const originalUmask = process.umask(0);
    try {
      vi.resetModules();
      const { SecurityLogger } = await import('@/lib/security-logger');
      SecurityLogger.logLoginSuccess(
        new Request('https://app.example.test/api/auth/oauth/callback'),
        'user@example.test',
        'account-1'
      );

      await vi.waitFor(async () => {
        expect(await readDailyRecords(logDir as string)).toHaveLength(1);
      });

      const dirStats = await fs.stat(logDir);
      const today = new Date().toISOString().split('T')[0];
      const fileStats = await fs.stat(path.join(logDir, `security-${today}.jsonl`));
      expect(dirStats.mode & 0o777).toBe(0o700);
      expect(fileStats.mode & 0o777).toBe(0o600);
    } finally {
      process.umask(originalUmask);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('tightens an existing log file to owner-only on write', async () => {
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'security-logs-existing-'));
    process.env.SECURITY_LOG_DIR = logDir;
    const today = new Date().toISOString().split('T')[0];
    const dailyFile = path.join(logDir, `security-${today}.jsonl`);
    await fs.writeFile(dailyFile, '{}\n');
    await fs.chmod(dailyFile, 0o644);
    vi.resetModules();

    const { SecurityLogger } = await import('@/lib/security-logger');
    SecurityLogger.logLoginSuccess(
      new Request('https://app.example.test/api/auth/oauth/callback'),
      'user@example.test',
      'account-1'
    );

    await vi.waitFor(async () => {
      expect((await fs.stat(dailyFile)).mode & 0o777).toBe(0o600);
    });
  });

  it('tightens a rotated archive to owner-only', async () => {
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'security-logs-archive-'));
    process.env.SECURITY_LOG_DIR = logDir;
    const today = new Date().toISOString().split('T')[0];
    const dailyFile = path.join(logDir, `security-${today}.jsonl`);
    await fs.writeFile(dailyFile, '');
    await fs.truncate(dailyFile, 11 * 1024 * 1024);
    await fs.chmod(dailyFile, 0o644);
    vi.resetModules();

    const { SecurityLogger } = await import('@/lib/security-logger');
    SecurityLogger.logLoginSuccess(
      new Request('https://app.example.test/api/auth/oauth/callback'),
      'user@example.test',
      'account-1'
    );

    await vi.waitFor(async () => {
      const files = await fs.readdir(logDir as string);
      expect(files.length).toBe(2);
    });
    const files = await fs.readdir(logDir);
    const archive = files.find((name) => name !== `security-${today}.jsonl`);
    expect(archive).toBeTruthy();
    expect((await fs.stat(path.join(logDir, archive!))).mode & 0o777).toBe(0o600);
    expect((await fs.stat(dailyFile)).mode & 0o777).toBe(0o600);
  });

  it('tightens kept archives during retention rotation', async () => {
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'security-logs-rotation-perms-'));
    process.env.SECURITY_LOG_DIR = logDir;
    const archive = path.join(logDir, 'security-2026-01-01.jsonl');
    await fs.writeFile(archive, '{}\n');
    await fs.chmod(archive, 0o644);
    vi.resetModules();

    const { __rotateSecurityLogsForTests } = await import('@/lib/security-logger');
    await __rotateSecurityLogsForTests();

    expect((await fs.stat(archive)).mode & 0o777).toBe(0o600);
  });

  it('truncates oversized request and user-agent headers', async () => {
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'security-logs-headers-'));
    process.env.SECURITY_LOG_DIR = logDir;
    vi.resetModules();

    const { SecurityLogger } = await import('@/lib/security-logger');
    SecurityLogger.logCspViolation(
      new Request('https://app.example.test/api/csp-report', {
        headers: {
          'x-auth-flow-id': 'a'.repeat(5000),
          'user-agent': 'b'.repeat(5000),
        },
      }),
      {}
    );

    await vi.waitFor(async () => {
      const records = await readDailyRecords(logDir as string);
      expect(records).toHaveLength(1);
      expect((records[0]?.requestId as string).length).toBe(128);
      expect((records[0]?.userAgent as string).length).toBe(512);
    });
  });
});
