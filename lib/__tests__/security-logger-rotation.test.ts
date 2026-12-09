/**
 * Regression test for the broken log rotation reported in #160: the oldest
 * files must be deleted, not whichever order `readdir` returned.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let logDir: string | undefined;

afterEach(async () => {
  vi.resetModules();
  delete process.env.SECURITY_LOG_DIR;
  if (logDir) await fs.rm(logDir, { recursive: true, force: true });
  logDir = undefined;
});

describe('security log rotation', () => {
  it('keeps the newest files when there are more than the limit', async () => {
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'security-logs-'));
    process.env.SECURITY_LOG_DIR = logDir;
    vi.resetModules();

    const names: string[] = [];
    for (let day = 1; day <= 12; day += 1) {
      const name = `security-2026-01-${String(day).padStart(2, '0')}.jsonl`;
      const filePath = path.join(logDir, name);
      await fs.writeFile(filePath, '{}\n');
      const mtime = new Date(2026, 0, day);
      await fs.utimes(filePath, mtime, mtime);
      names.push(name);
    }

    const { __rotateSecurityLogsForTests } = await import('@/lib/security-logger');
    await __rotateSecurityLogsForTests();

    const remaining = (await fs.readdir(logDir)).sort();
    expect(remaining).toEqual(names.slice(2));
  });
});
