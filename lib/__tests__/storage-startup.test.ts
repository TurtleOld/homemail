import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('storage cold start', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-storage-startup-test-'));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    vi.resetModules();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('opens one connection and migrates once when cold-start callers race', async () => {
    const labelsFile = path.join(dataDir, 'labels_account-1.json');
    await fs.writeFile(labelsFile, JSON.stringify([{ id: 'label-1', name: 'Work' }]));
    const realLink = fs.link.bind(fs);
    const linkSpy = vi.spyOn(fs, 'link').mockImplementation((from, to) =>
      realLink(from, to),
    );

    const { getStorageDatabase } = await import('@/lib/database');
    const connections = await Promise.all(
      Array.from({ length: 5 }, () => getStorageDatabase()),
    );

    expect(new Set(connections).size).toBe(1);
    expect(linkSpy.mock.calls.filter(([from]) => from === labelsFile)).toHaveLength(1);
    expect(await fs.readdir(path.join(dataDir, 'legacy-json-backup'))).toEqual([
      'labels_account-1.json',
    ]);
  });
});
