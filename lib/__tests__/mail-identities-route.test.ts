/**
 * Sender identities available to the composer.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getIdentities: vi.fn(),
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: () => ({ getIdentities: mocks.getIdentities }),
}));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { GET } from '@/app/api/mail/identities/route';

describe('GET /api/mail/identities', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.getIdentities.mockResolvedValue([
      { id: 'identity-1', email: 'user@example.test', name: 'Main User' },
      { id: 'identity-2', email: 'alias@example.test', name: 'Alias Name' },
    ]);
  });

  it('returns the identities with their ids and display names', async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { id: 'identity-1', email: 'user@example.test', name: 'Main User' },
      { id: 'identity-2', email: 'alias@example.test', name: 'Alias Name' },
    ]);
    expect(mocks.getIdentities).toHaveBeenCalledWith('account-1');
  });

  it('requires a session', async () => {
    mocks.getSession.mockResolvedValue(null);

    const response = await GET();

    expect(response.status).toBe(401);
  });
});
