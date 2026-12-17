/**
 * Forwarding API backed by the managed homemail-forwarding Sieve script.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { GET, POST } from '@/app/api/mail/forwarding/route';
import { FORWARDING_SCRIPT_NAME } from '@/lib/mail-forwarding';
import { createSieveProvider } from './support/sieve-provider-fixture';

function request(method: string, body?: unknown) {
  return new NextRequest('https://app.example.test/api/mail/forwarding', {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('/api/mail/forwarding', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.__legacyAutoSortSieveConfirmedAccounts = undefined;
    consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
  });

  it('enables forwarding by creating and activating the managed script', async () => {
    const sieve = createSieveProvider([]);
    mocks.getMailProviderForAccount.mockReturnValue(sieve.provider);

    const response = await POST(
      request('POST', {
        enabled: true,
        email: 'destination@example.test',
        keepCopy: true,
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      enabled: true,
      email: 'destination@example.test',
      keepCopy: true,
      activeScript: expect.objectContaining({ name: FORWARDING_SCRIPT_NAME }),
      conflict: false,
    });
    expect(sieve.contentById()).toEqual([
      {
        id: expect.any(String),
        name: FORWARDING_SCRIPT_NAME,
        isActive: true,
        content: 'redirect "destination@example.test";\nkeep;\n',
      },
    ]);
  });

  it('restores the forwarding state from the server', async () => {
    const sieve = createSieveProvider([
      {
        id: 'script-managed',
        name: FORWARDING_SCRIPT_NAME,
        content: 'redirect "archive@example.test";\nkeep;\n',
        isActive: true,
      },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue(sieve.provider);

    const response = await GET(request('GET'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      enabled: true,
      email: 'archive@example.test',
      keepCopy: true,
      activeScript: { id: 'script-managed', name: FORWARDING_SCRIPT_NAME },
      conflict: false,
    });
  });

  it('reports an active third-party script conflict without changing it', async () => {
    const sieve = createSieveProvider([
      { id: 'script-user', name: 'personal', content: 'keep;', isActive: true },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue(sieve.provider);

    const response = await POST(
      request('POST', {
        enabled: true,
        email: 'destination@example.test',
        keepCopy: true,
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'Another Sieve script is active',
      code: 'active_script_conflict',
      activeScript: { id: 'script-user', name: 'personal' },
    });
    expect(sieve.createOrUpdateSieveScript).not.toHaveBeenCalled();
    expect(sieve.contentById()).toEqual([
      { id: 'script-user', name: 'personal', isActive: true, content: 'keep;' },
    ]);
  });

  it('switches the active script after explicit confirmation and preserves the user script', async () => {
    const sieve = createSieveProvider([
      { id: 'script-user', name: 'personal', content: 'keep;', isActive: true },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue(sieve.provider);

    const response = await POST(
      request('POST', {
        enabled: true,
        email: 'destination@example.test',
        keepCopy: false,
        confirmSwitchActiveScriptId: 'script-user',
      })
    );

    expect(response.status).toBe(200);
    expect(sieve.contentById()).toEqual(
      expect.arrayContaining([
        { id: 'script-user', name: 'personal', isActive: false, content: 'keep;' },
        {
          id: expect.any(String),
          name: FORWARDING_SCRIPT_NAME,
          isActive: true,
          content: 'redirect "destination@example.test";\n',
        },
      ])
    );
  });

  it('reports the new active script when the confirmed script is no longer active', async () => {
    const sieve = createSieveProvider([
      { id: 'script-a', name: 'alpha', content: 'keep;', isActive: false },
      { id: 'script-b', name: 'beta', content: 'keep;', isActive: true },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue(sieve.provider);

    const response = await POST(
      request('POST', {
        enabled: true,
        email: 'destination@example.test',
        keepCopy: true,
        confirmSwitchActiveScriptId: 'script-a',
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: 'active_script_conflict',
      activeScript: { id: 'script-b', name: 'beta' },
    });
    expect(sieve.createOrUpdateSieveScript).not.toHaveBeenCalled();
  });

  it('returns state_mismatch with the current state when a script state conflict has no other active script', async () => {
    const sieve = createSieveProvider([
      { id: 'script-user', name: 'personal', content: 'keep;', isActive: false },
    ]);
    const original = sieve.createOrUpdateSieveScript.getMockImplementation();
    if (!original) {
      throw new Error('fixture is missing the createOrUpdate implementation');
    }
    sieve.createOrUpdateSieveScript.mockImplementationOnce(async (params) => {
      sieve.activateExternally(null);
      return original(params);
    });
    mocks.getMailProviderForAccount.mockReturnValue(sieve.provider);

    const response = await POST(
      request('POST', {
        enabled: true,
        email: 'destination@example.test',
        keepCopy: true,
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'Sieve script state changed. Reload and try again.',
      code: 'state_mismatch',
      state: {
        enabled: false,
        email: '',
        keepCopy: true,
        activeScript: null,
        conflict: false,
      },
    });
    expect(sieve.contentById()).toEqual([
      { id: 'script-user', name: 'personal', isActive: false, content: 'keep;' },
    ]);
  });

  it('disables forwarding by deleting the managed script', async () => {
    const sieve = createSieveProvider([
      {
        id: 'script-managed',
        name: FORWARDING_SCRIPT_NAME,
        content: 'redirect "destination@example.test";\n',
        isActive: true,
      },
      { id: 'script-user', name: 'personal', content: 'keep;', isActive: false },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue(sieve.provider);

    const response = await POST(request('POST', { enabled: false }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      enabled: false,
      conflict: false,
    });
    expect(sieve.contentById().map((script) => script.id)).toEqual(['script-user']);
  });

  it('validates the forwarding address', async () => {
    const sieve = createSieveProvider([]);
    mocks.getMailProviderForAccount.mockReturnValue(sieve.provider);

    const missing = await POST(request('POST', { enabled: true }));
    expect(missing.status).toBe(400);

    const invalid = await POST(
      request('POST', { enabled: true, email: 'not-an-address' })
    );
    expect(invalid.status).toBe(400);
    expect(sieve.createOrUpdateSieveScript).not.toHaveBeenCalled();
  });

  it('reports Sieve as unavailable when the provider has no Sieve access', async () => {
    mocks.getMailProviderForAccount.mockReturnValue({});

    const getResponse = await GET(request('GET'));
    expect(getResponse.status).toBe(501);
    await expect(getResponse.json()).resolves.toEqual({
      error: 'Forwarding is not supported by this server',
    });

    const postResponse = await POST(request('POST', { enabled: false }));
    expect(postResponse.status).toBe(501);
  });

  it('requires a session', async () => {
    mocks.getSession.mockResolvedValue(null);

    expect((await GET(request('GET'))).status).toBe(401);
    expect((await POST(request('POST', { enabled: false }))).status).toBe(401);
  });

  it('does not expose internal provider details on failure', async () => {
    const provider = {
      getSieveScriptsWithState: vi.fn(async () => {
        throw new Error('connect ECONNREFUSED http://stalwart-internal:8080 secret');
      }),
      createOrUpdateSieveScript: vi.fn(),
      deleteSieveScript: vi.fn(),
    };
    mocks.getMailProviderForAccount.mockReturnValue(provider);

    const response = await GET(request('GET'));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: 'Failed to load forwarding settings',
    });
    consoleSpy.mockRestore();
  });

  it('deactivates and deletes the managed script only', async () => {
    const sieve = createSieveProvider([
      { id: 'script-user', name: 'personal', content: 'keep;', isActive: true },
      {
        id: 'script-managed',
        name: FORWARDING_SCRIPT_NAME,
        content: 'redirect "destination@example.test";\n',
        isActive: false,
      },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue(sieve.provider);

    const response = await POST(request('POST', { enabled: false }));

    expect(response.status).toBe(200);
    expect(sieve.contentById()).toEqual([
      { id: 'script-user', name: 'personal', isActive: true, content: 'keep;' },
    ]);
    expect(sieve.deleteSieveScript).toHaveBeenCalledWith('script-managed', 'account-1', {
      state: 'state-1',
      isActive: false,
    });
  });
});
