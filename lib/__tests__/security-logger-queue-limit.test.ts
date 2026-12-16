import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appendFile: vi.fn(),
  mkdir: vi.fn(),
  stat: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  default: {
    appendFile: mocks.appendFile,
    mkdir: mocks.mkdir,
    readdir: vi.fn(),
    stat: mocks.stat,
    rename: vi.fn(),
    unlink: vi.fn(),
  },
}));
vi.mock('@/lib/logger', () => ({
  logger: {
    info: mocks.loggerInfo,
    warn: mocks.loggerWarn,
    error: mocks.loggerError,
    debug: vi.fn(),
  },
}));

describe('security logger write queue limit', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
    process.env.SECURITY_LOG_DIR = '/tmp/security-logger-queue-test';
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.stat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mocks.appendFile.mockReturnValue(new Promise(() => {}));
  });

  afterEach(() => {
    delete process.env.SECURITY_LOG_DIR;
  });

  it('falls back to console output when pending writes reach the limit', async () => {
    const { SecurityLogger } = await import('@/lib/security-logger');
    const request = new Request('https://app.example.test/api/auth/oauth/callback');

    for (let index = 0; index < 1000; index += 1) {
      SecurityLogger.logLoginSuccess(request, `queued-${index}@example.test`, 'account-1');
    }
    for (let index = 0; index < 5; index += 1) {
      SecurityLogger.logLoginSuccess(request, `overflow-${index}@example.test`, 'account-1');
    }

    expect(mocks.loggerInfo).toHaveBeenCalledTimes(5);
    expect(
      mocks.loggerInfo.mock.calls.map((call) => (call[1] as { email?: string }).email)
    ).toEqual([
      'overflow-0@example.test',
      'overflow-1@example.test',
      'overflow-2@example.test',
      'overflow-3@example.test',
      'overflow-4@example.test',
    ]);
  });
});
