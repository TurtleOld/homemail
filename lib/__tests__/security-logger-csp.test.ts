/**
 * The CSP violation record itself: the endpoint must write a `csp_violation`
 * event, not a generic suspicious-activity event.
 */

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

describe('SecurityLogger.logCspViolation', () => {
  it('writes a csp_violation event record', async () => {
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'csp-logs-'));
    process.env.SECURITY_LOG_DIR = logDir;
    // Without a trusted proxy the logger records 'unknown' instead of the header.
    process.env.TRUST_PROXY = 'true';
    vi.resetModules();

    const { SecurityLogger } = await import('@/lib/security-logger');
    const request = new Request('https://app.example.test/api/csp-report', {
      method: 'POST',
      headers: { 'x-real-ip': '203.0.113.20' },
    });

    SecurityLogger.logCspViolation(request, { blockedUri: 'https://evil.test/x.js' });

    await vi.waitFor(async () => {
      const [fileName] = await fs.readdir(logDir as string);
      const records = (await fs.readFile(path.join(logDir as string, fileName), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        type: 'csp_violation',
        ip: '203.0.113.20',
        details: { blockedUri: 'https://evil.test/x.js' },
      });
    });
  });
});
