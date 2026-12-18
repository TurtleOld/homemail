import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  startAutoSortDaemon: vi.fn(async () => {}),
  migrateQueuedScheduledMessages: vi.fn(async () => []),
}));

vi.mock('@/lib/auto-sort-daemon', () => ({
  startAutoSortDaemon: mocks.startAutoSortDaemon,
}));
vi.mock('@/lib/scheduled-message-migration', () => ({
  migrateQueuedScheduledMessages: mocks.migrateQueuedScheduledMessages,
}));

import { register } from '@/instrumentation';

describe('server instrumentation startup', () => {
  const originalRuntime = process.env.NEXT_RUNTIME;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_RUNTIME = 'nodejs';
  });

  afterEach(() => {
    if (originalRuntime === undefined) {
      delete process.env.NEXT_RUNTIME;
    } else {
      process.env.NEXT_RUNTIME = originalRuntime;
    }
  });

  it('starts the scheduled-message migration in the Node.js runtime', async () => {
    await register();

    expect(mocks.startAutoSortDaemon).toHaveBeenCalledOnce();
    expect(mocks.migrateQueuedScheduledMessages).toHaveBeenCalledOnce();
  });

  it('does not start daemons outside the Node.js runtime', async () => {
    process.env.NEXT_RUNTIME = 'edge';

    await register();

    expect(mocks.startAutoSortDaemon).not.toHaveBeenCalled();
    expect(mocks.migrateQueuedScheduledMessages).not.toHaveBeenCalled();
  });
});
