import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getProvider: vi.fn(),
  getIdentityEmails: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({ getMailProviderForAccount: mocks.getProvider }));

import { POST } from '@/app/api/aliases/check/route';

/**
 * Builds an alias-check request.
 *
 * Args:
 *   body: Request body to send as JSON.
 *
 * Returns:
 *   The request the settings screen sends.
 */
function post(body: unknown) {
  return new NextRequest('https://app.example.test/api/aliases/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('/api/aliases/check validation and provider call', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.getProvider.mockReturnValue({ getIdentityEmails: mocks.getIdentityEmails });
    mocks.getIdentityEmails.mockResolvedValue(['User@example.test']);
  });

  it('rejects a body whose aliases are not a list', async () => {
    const response = await POST(post({ aliases: 'user@example.test' }));

    expect(response.status).toBe(400);
    expect(mocks.getProvider).not.toHaveBeenCalled();
  });

  it('rejects an invalid alias address', async () => {
    const response = await POST(post({ aliases: [{ email: 'not-an-address' }] }));

    expect(response.status).toBe(400);
    expect(mocks.getProvider).not.toHaveBeenCalled();
  });

  it('rejects a malformed JSON body as a client error', async () => {
    const response = await POST(
      new NextRequest('https://app.example.test/api/aliases/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.getProvider).not.toHaveBeenCalled();
  });

  it('matches aliases against the identities of the typed provider method', async () => {
    const response = await POST(
      post({ aliases: [{ email: 'user@example.test' }, { email: 'other@example.test' }] })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.getIdentityEmails).toHaveBeenCalledWith('account-1');
    expect(body.results).toEqual([
      expect.objectContaining({ email: 'user@example.test', exists: true }),
      expect.objectContaining({ email: 'other@example.test', exists: false }),
    ]);
  });

  it('reports a failed server lookup instead of a missing alias', async () => {
    mocks.getIdentityEmails.mockRejectedValue(new Error('fetch failed'));

    const response = await POST(post({ aliases: [{ email: 'user@example.test' }] }));
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.results).toEqual([
      { email: 'user@example.test', exists: false, error: 'Failed to check' },
    ]);
    expect(body.message).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('fetch failed');
  });
});
