/**
 * Round trips of replacing a stored draft.
 *
 * Replacing a draft already knows the drafts mailbox and the account the
 * session reported, so it must not ask the server for either of them again.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'account-1' },
  accounts: { 'account-1': { name: 'owner@example.test' } },
};

describe('StalwartJMAPProvider saveDraft round trips', () => {
  it('replaces a draft without looking up the mailboxes or the account again', async () => {
    const request = vi.fn().mockResolvedValue({
      methodResponses: [['Email/set', { created: { draft1: { id: 'draft-2' } } }, '0']],
    });
    const getSession = vi.fn().mockResolvedValue(SESSION);
    const getMailboxes = vi.fn().mockResolvedValue([{ id: 'drafts-1', role: 'drafts' }]);
    const getEmails = vi.fn().mockResolvedValue([
      { id: 'draft-1', keywords: { $draft: true }, mailboxIds: { 'drafts-1': true } },
    ]);
    const destroyEmails = vi.fn().mockResolvedValue(undefined);
    const provider = new StalwartJMAPProvider();
    (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
      .fn()
      .mockResolvedValue({ getSession, getMailboxes, getEmails, request, destroyEmails });
    const getAccount = vi.spyOn(provider, 'getAccount');

    await provider.saveDraft('account-1', {
      id: 'draft-1',
      to: [],
      subject: 'Report',
      html: '<p>Body</p>',
    });

    expect(getMailboxes).toHaveBeenCalledTimes(1);
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(getAccount).not.toHaveBeenCalled();
    expect(destroyEmails).toHaveBeenCalledWith(['draft-1'], 'account-1');
  });

  it('takes the default sender from the account address the session reports', async () => {
    const request = vi.fn().mockResolvedValue({
      methodResponses: [['Email/set', { created: { draft1: { id: 'draft-1' } } }, '0']],
    });
    const provider = new StalwartJMAPProvider();
    (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
      .fn()
      .mockResolvedValue({
        getSession: vi.fn().mockResolvedValue(SESSION),
        getMailboxes: vi.fn().mockResolvedValue([{ id: 'drafts-1', role: 'drafts' }]),
        getEmails: vi.fn().mockResolvedValue([]),
        request,
        destroyEmails: vi.fn(),
      });

    await provider.saveDraft('account-1', { to: [], subject: 'Report', html: '<p>Body</p>' });

    const methodCalls = request.mock.calls[0][0] as Array<[string, Record<string, any>, string]>;
    expect(methodCalls[0][1].create.draft1.from).toEqual([
      { email: 'owner@example.test', name: 'owner' },
    ]);
  });
});
