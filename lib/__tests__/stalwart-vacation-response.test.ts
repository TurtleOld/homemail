/**
 * VacationResponse support through the Stalwart JMAP provider.
 *
 * The provider resolves the real account id, checks that the server advertises
 * the vacationresponse capability and delegates to the JMAP client.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { UnsupportedCapabilityError } from '@/providers/stalwart-jmap/jmap-capabilities';

const VACATION_CAPABILITY = 'urn:ietf:params:jmap:vacationresponse';

const SESSION = {
  primaryAccounts: { mail: 'account-1' },
  capabilities: { [VACATION_CAPABILITY]: {} },
  accounts: {
    'account-1': {
      id: 'account-1',
      accountCapabilities: { [VACATION_CAPABILITY]: {} },
    },
  },
};

const VACATION_RESPONSE = {
  id: 'singleton',
  isEnabled: true,
  fromDate: '2026-12-20T00:00:00Z',
  toDate: null,
  subject: 'Away',
  textBody: 'Back later',
  htmlBody: null,
};

function providerWithClient(session: unknown = SESSION) {
  const getVacationResponse = vi.fn(async () => VACATION_RESPONSE);
  const setVacationResponse = vi.fn(async () => undefined);
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue({
      getSession: vi.fn().mockResolvedValue(session),
      getVacationResponse,
      setVacationResponse,
    });
  return { provider, getVacationResponse, setVacationResponse };
}

describe('StalwartJMAPProvider VacationResponse', () => {
  it('reads the auto-reply state for the selected account', async () => {
    const { provider, getVacationResponse } = providerWithClient();

    await expect(provider.getVacationResponse('account-1')).resolves.toEqual(VACATION_RESPONSE);
    expect(getVacationResponse).toHaveBeenCalledWith('account-1');
  });

  it('sends auto-reply updates through the client', async () => {
    const { provider, setVacationResponse } = providerWithClient();
    const updates = { isEnabled: false, subject: null, textBody: null };

    await provider.setVacationResponse('account-1', updates);

    expect(setVacationResponse).toHaveBeenCalledWith('account-1', updates);
  });

  it('passes ifInState to the client when provided', async () => {
    const { provider, setVacationResponse } = providerWithClient();
    const updates = { isEnabled: true, subject: 'Away' };

    await provider.setVacationResponse('account-1', updates, { ifInState: 'sieve-state-1' });

    expect(setVacationResponse).toHaveBeenCalledWith('account-1', updates, {
      ifInState: 'sieve-state-1',
    });
  });

  it('reports auto-reply as unsupported when the account lacks the capability', async () => {
    const { provider, getVacationResponse, setVacationResponse } = providerWithClient({
      ...SESSION,
      accounts: {
        'account-1': { id: 'account-1', accountCapabilities: {} },
      },
    });

    await expect(provider.getVacationResponse('account-1')).rejects.toBeInstanceOf(
      UnsupportedCapabilityError
    );
    await expect(
      provider.setVacationResponse('account-1', { isEnabled: true })
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(getVacationResponse).not.toHaveBeenCalled();
    expect(setVacationResponse).not.toHaveBeenCalled();
  });
});
