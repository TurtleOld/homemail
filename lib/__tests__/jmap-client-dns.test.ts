/**
 * DNS behaviour of the JMAP client module.
 *
 * The client used to replace the process-wide resolvers at import time, which
 * breaks name resolution for everything else running in the same process —
 * `extra_hosts` entries in particular are only served by the configured
 * resolver, not by a public one.
 */

import { describe, expect, it, vi } from 'vitest';

const dnsMocks = vi.hoisted(() => ({ setServers: vi.fn() }));

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  return {
    ...actual,
    default: { ...actual, setServers: dnsMocks.setServers },
    setServers: dnsMocks.setServers,
  };
});

describe('JMAP client module import', () => {
  it('leaves the process-wide DNS servers alone', async () => {
    vi.resetModules();

    await import('@/providers/stalwart-jmap/jmap-client');

    expect(dnsMocks.setServers).not.toHaveBeenCalled();
  });
});
