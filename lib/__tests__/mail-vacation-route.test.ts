/**
 * Auto-reply API backed by native JMAP VacationResponse.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  checkRateLimit: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/logger', () => ({ logger: mocks.logger }));

import { GET, POST } from '@/app/api/mail/vacation/route';
import { UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-capabilities';
import { SieveStateMismatchError } from '@/providers/mail-provider';
import { createSieveProvider } from './support/sieve-provider-fixture';

function createVacationProvider() {
  let state = {
    id: 'singleton',
    state: 'vacation-state-1',
    isEnabled: false,
    fromDate: null as string | null,
    toDate: null as string | null,
    subject: null as string | null,
    textBody: null as string | null,
    htmlBody: null as string | null,
  };
  const getVacationResponse = vi.fn(async () => ({ ...state }));
  const setVacationResponse = vi.fn(async (_accountId: string, updates: Partial<typeof state>) => {
    state = { ...state, ...updates };
  });
  return {
    provider: { getVacationResponse, setVacationResponse },
    getVacationResponse,
    setVacationResponse,
    current: () => state,
  };
}

function request(method: string, body?: unknown) {
  return new NextRequest('https://app.example.test/api/mail/vacation', {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('/api/mail/vacation', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 99, resetAt: 0 });
  });

  it('returns the current VacationResponse from the server', async () => {
    const vacation = createVacationProvider();
    mocks.getMailProviderForAccount.mockReturnValue(vacation.provider);

    const response = await GET(request('GET'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(vacation.current());
    expect(vacation.getVacationResponse).toHaveBeenCalledWith('account-1');
  });

  it('updates the VacationResponse and returns the updated state on the next read', async () => {
    const vacation = createVacationProvider();
    mocks.getMailProviderForAccount.mockReturnValue(vacation.provider);
    const updates = {
      isEnabled: true,
      subject: 'On vacation',
      textBody: 'I will reply later',
      fromDate: '2026-12-20T00:00:00.000Z',
      toDate: '2026-12-31T23:59:00.000Z',
    };

    const response = await POST(request('POST', updates));

    expect(response.status).toBe(200);
    expect(vacation.setVacationResponse).toHaveBeenCalledWith('account-1', updates, {
      ifInState: 'vacation-state-1',
    });
    const after = await GET(request('GET'));
    await expect(after.json()).resolves.toMatchObject(updates);
  });

  it('clears the schedule dates when they are sent as null', async () => {
    const vacation = createVacationProvider();
    mocks.getMailProviderForAccount.mockReturnValue(vacation.provider);
    await vacation.setVacationResponse('account-1', {
      fromDate: '2026-12-20T00:00:00.000Z',
      toDate: '2026-12-31T23:59:00.000Z',
    });

    const response = await POST(
      request('POST', { isEnabled: false, fromDate: null, toDate: null })
    );

    expect(response.status).toBe(200);
    expect(vacation.current()).toMatchObject({ isEnabled: false, fromDate: null, toDate: null });
  });

  it('reports the VacationResponse capability as unavailable', async () => {
    const provider = {
      getVacationResponse: vi.fn(async () => {
        throw new UnsupportedCapabilityError('urn:ietf:params:jmap:vacationresponse');
      }),
      setVacationResponse: vi.fn(async () => {
        throw new UnsupportedCapabilityError('urn:ietf:params:jmap:vacationresponse');
      }),
    };
    mocks.getMailProviderForAccount.mockReturnValue(provider);

    const getResponse = await GET(request('GET'));
    expect(getResponse.status).toBe(501);
    await expect(getResponse.json()).resolves.toEqual({
      error: 'Auto-reply is not supported by this server',
    });

    const postResponse = await POST(request('POST', { isEnabled: true }));
    expect(postResponse.status).toBe(501);
    await expect(postResponse.json()).resolves.toEqual({
      error: 'Auto-reply is not supported by this server',
    });
  });

  it('requires explicit confirmation before enabling auto-reply while another Sieve script is active', async () => {
    const vacation = createVacationProvider();
    const sieve = createSieveProvider([
      { id: 'script-user', name: 'personal', content: 'keep;', isActive: true },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue({
      ...vacation.provider,
      ...(sieve.provider as unknown as Record<string, unknown>),
    });

    const conflictResponse = await POST(
      request('POST', { isEnabled: true, subject: 'Away', textBody: 'Back later' })
    );

    expect(conflictResponse.status).toBe(409);
    await expect(conflictResponse.json()).resolves.toEqual({
      error: 'Another Sieve script is active',
      code: 'active_script_conflict',
      activeScript: { id: 'script-user', name: 'personal' },
    });
    expect(vacation.setVacationResponse).not.toHaveBeenCalled();

    const confirmedResponse = await POST(
      request('POST', {
        isEnabled: true,
        subject: 'Away',
        textBody: 'Back later',
        confirmSwitchActiveScriptId: 'script-user',
      })
    );

    expect(confirmedResponse.status).toBe(200);
    expect(vacation.setVacationResponse).toHaveBeenCalledWith(
      'account-1',
      {
        isEnabled: true,
        subject: 'Away',
        textBody: 'Back later',
      },
      { ifInState: 'vacation-state-1' }
    );
  });

  it.each([
    ['name', { id: 'script-vacation', name: 'vacation' }],
    ['id', { id: 'vacation', name: 'custom-name' }],
    ['managed name', { id: 'script-managed', name: 'managed' }],
    ['managed id', { id: 'managed', name: 'custom-name' }],
  ])(
    'allows editing enabled auto-reply when the active Sieve script is the vacation script identified by %s',
    async (_label, activeScript) => {
      const vacation = createVacationProvider();
      const sieve = createSieveProvider([
        { ...activeScript, content: '', isActive: true },
      ]);
      mocks.getMailProviderForAccount.mockReturnValue({
        ...vacation.provider,
        ...(sieve.provider as unknown as Record<string, unknown>),
      });

      const response = await POST(
        request('POST', {
          isEnabled: true,
          subject: 'Updated subject',
          textBody: 'Updated body',
        })
      );

      expect(response.status).toBe(200);
      expect(vacation.setVacationResponse).toHaveBeenCalledWith(
        'account-1',
        {
          isEnabled: true,
          subject: 'Updated subject',
          textBody: 'Updated body',
        },
        { ifInState: 'vacation-state-1' }
      );
    }
  );

  it('rejects confirmation for an active Sieve script that changed', async () => {
    const vacation = createVacationProvider();
    const sieve = createSieveProvider([
      { id: 'script-a', name: 'alpha', content: 'keep;', isActive: false },
      { id: 'script-b', name: 'beta', content: 'keep;', isActive: true },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue({
      ...vacation.provider,
      ...(sieve.provider as unknown as Record<string, unknown>),
    });

    const response = await POST(
      request('POST', {
        isEnabled: true,
        confirmSwitchActiveScriptId: 'script-a',
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: 'active_script_conflict',
      activeScript: { id: 'script-b', name: 'beta' },
    });
    expect(vacation.setVacationResponse).not.toHaveBeenCalled();
  });

  it('reports a VacationResponse state mismatch without mixing in the Sieve conflict check', async () => {
    const vacation = createVacationProvider();
    const sieve = createSieveProvider([
      { id: 'vacation', name: 'vacation', content: '', isActive: true },
      { id: 'script-b', name: 'beta', content: 'keep;', isActive: false },
    ]);
    const setVacationResponse = vi.fn(async () => {
      sieve.activateExternally('script-b');
      throw new SieveStateMismatchError('VacationResponse/set error (stateMismatch)');
    });
    mocks.getMailProviderForAccount.mockReturnValue({
      getVacationResponse: vacation.getVacationResponse,
      setVacationResponse,
      ...(sieve.provider as unknown as Record<string, unknown>),
    });

    const response = await POST(request('POST', { isEnabled: true, subject: 'Away' }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: 'state_mismatch',
      error: expect.stringMatching(/try again/i),
    });
    expect(setVacationResponse).toHaveBeenCalledWith(
      'account-1',
      { isEnabled: true, subject: 'Away' },
      { ifInState: 'vacation-state-1' }
    );
  });

  it('uses the VacationResponse state instead of the SieveScript state', async () => {
    const vacation = createVacationProvider();
    const sieve = createSieveProvider([
      { id: 'vacation', name: 'vacation', content: '', isActive: true },
    ]);
    mocks.getMailProviderForAccount.mockReturnValue({
      ...vacation.provider,
      ...(sieve.provider as unknown as Record<string, unknown>),
    });

    const response = await POST(request('POST', { isEnabled: true, subject: 'Away' }));

    expect(response.status).toBe(200);
    expect(vacation.setVacationResponse).toHaveBeenCalledWith(
      'account-1',
      { isEnabled: true, subject: 'Away' },
      { ifInState: 'vacation-state-1' }
    );
    expect(sieve.provider.getSieveScriptsWithState).toHaveBeenCalled();
  });

  it('returns state_mismatch when vacation saving hits a state mismatch without another active script', async () => {
    const vacation = createVacationProvider();
    const sieve = createSieveProvider([
      { id: 'vacation', name: 'vacation', content: '', isActive: true },
    ]);
    const setVacationResponse = vi.fn(async () => {
      sieve.activateExternally(null);
      throw new SieveStateMismatchError('VacationResponse/set error (stateMismatch)');
    });
    mocks.getMailProviderForAccount.mockReturnValue({
      getVacationResponse: vacation.getVacationResponse,
      setVacationResponse,
      ...(sieve.provider as unknown as Record<string, unknown>),
    });

    const response = await POST(request('POST', { isEnabled: true, subject: 'Away' }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: 'state_mismatch',
      error: expect.stringMatching(/try again/i),
    });
  });

  it('ignores a missing Sieve capability when enabling auto-reply', async () => {
    const vacation = createVacationProvider();
    mocks.getMailProviderForAccount.mockReturnValue({
      ...vacation.provider,
      getSieveScriptsWithState: vi.fn(async () => {
        throw new UnsupportedCapabilityError('urn:ietf:params:jmap:sieve');
      }),
    });

    const response = await POST(request('POST', { isEnabled: true }));

    expect(response.status).toBe(200);
    expect(vacation.setVacationResponse).toHaveBeenCalledWith(
      'account-1',
      { isEnabled: true },
      { ifInState: 'vacation-state-1' }
    );
  });

  it('rejects an invalid date value', async () => {
    const vacation = createVacationProvider();
    mocks.getMailProviderForAccount.mockReturnValue(vacation.provider);

    const response = await POST(
      request('POST', { isEnabled: true, fromDate: 'not-a-date' })
    );

    expect(response.status).toBe(400);
    expect(vacation.setVacationResponse).not.toHaveBeenCalled();
  });

  it('rejects an oversized auto-reply body before parsing it', async () => {
    const vacation = createVacationProvider();
    mocks.getMailProviderForAccount.mockReturnValue(vacation.provider);
    const oversized = new NextRequest('https://app.example.test/api/mail/vacation', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '999999999' },
      body: JSON.stringify({ isEnabled: true }),
    });

    const response = await POST(oversized);

    expect(response.status).toBe(413);
    expect(vacation.setVacationResponse).not.toHaveBeenCalled();
  });

  it('rejects auto-reply fields above their schema limits', async () => {
    const vacation = createVacationProvider();
    mocks.getMailProviderForAccount.mockReturnValue(vacation.provider);

    const response = await POST(request('POST', { isEnabled: true, subject: 'x'.repeat(1001) }));

    expect(response.status).toBe(400);
    expect(vacation.setVacationResponse).not.toHaveBeenCalled();
  });

  it('rate limits saving auto-reply settings', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const req = request('POST', { isEnabled: true });

    const response = await POST(req);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many requests', resetAt: 1234 });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('account-1:unknown', 'api', req, 'unknown');
  });

  it('requires a session', async () => {
    mocks.getSession.mockResolvedValue(null);

    expect((await GET(request('GET'))).status).toBe(401);
    expect((await POST(request('POST', { isEnabled: true }))).status).toBe(401);
  });

  it('does not expose internal provider details on failure', async () => {
    const provider = {
      getVacationResponse: vi.fn(async () => {
        throw new Error('connect ECONNREFUSED http://stalwart-internal:8080 secret');
      }),
      setVacationResponse: vi.fn(async () => {
        throw new Error('set secret failure');
      }),
    };
    mocks.getMailProviderForAccount.mockReturnValue(provider);

    const getResponse = await GET(request('GET'));
    expect(getResponse.status).toBe(500);
    await expect(getResponse.json()).resolves.toEqual({
      error: 'Failed to load auto-reply settings',
    });

    const postResponse = await POST(request('POST', { isEnabled: true }));
    expect(postResponse.status).toBe(500);
    await expect(postResponse.json()).resolves.toEqual({
      error: 'Failed to save auto-reply settings',
    });
    consoleSpy.mockRestore();
  });
});
