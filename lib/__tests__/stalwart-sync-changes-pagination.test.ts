/**
 * Email/changes pagination in the Stalwart provider sync cycle.
 *
 * When a server reports hasMoreChanges, every following page must be read so
 * the created ids from all pages reach the realtime listeners.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({
  readStorage: vi.fn(),
  writeStorage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/storage', () => ({
  readStorage: storage.readStorage,
  writeStorage: storage.writeStorage,
}));

import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { mail: 'jmap-account' },
  accounts: { 'jmap-account': { accountCapabilities: {} } },
  capabilities: {},
};

function providerWithPagedChanges() {
  const getEmailChanges = vi.fn(async (sinceState: string) => {
    if (sinceState === 'email-1') {
      return {
        created: ['new-1'],
        updated: [],
        destroyed: [],
        newState: 'email-2',
        hasMoreChanges: true,
      };
    }
    if (sinceState === 'email-2') {
      return {
        created: ['new-2', 'new-3'],
        updated: ['changed-1'],
        destroyed: [],
        newState: 'email-3',
        hasMoreChanges: false,
      };
    }
    return {
      created: [],
      updated: [],
      destroyed: [],
      newState: sinceState,
      hasMoreChanges: false,
    };
  });
  const getEmails = vi.fn(async (ids: string[]) =>
    ids.map((id) => ({ id, mailboxIds: { 'inbox-1': true } }))
  );
  const client = {
    getSession: vi.fn().mockResolvedValue(SESSION),
    getMailboxChanges: vi.fn().mockResolvedValue({
      changed: [],
      destroyed: [],
      newState: 'mailbox-2',
      hasMoreChanges: false,
    }),
    getEmailChanges,
    getEmails,
  };
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  return { provider, getEmailChanges, getEmails };
}

describe('StalwartJMAPProvider Email/changes pagination', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    storage.readStorage.mockResolvedValue({
      mailboxState: 'mailbox-1',
      emailObjectState: 'email-1',
      savedAt: Date.now(),
    });
  });

  afterEach(() => {
    globalThis.__jmapSubscriptionEntries?.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('reads every page and emits message.new for created ids from each page', async () => {
    const { provider, getEmailChanges, getEmails } = providerWithPagedChanges();
    const events: Array<{ type: string; data: any }> = [];

    const unsubscribe = provider.subscribeToUpdates('account-1', (event) => {
      events.push(event);
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(getEmailChanges.mock.calls).toEqual([
      ['email-1', 'jmap-account'],
      ['email-2', 'jmap-account'],
    ]);
    expect(getEmails).toHaveBeenCalledWith(['new-1', 'new-2', 'new-3'], {
      accountId: 'jmap-account',
      properties: ['id', 'mailboxIds'],
    });
    expect(events.filter((event) => event.type === 'message.new').map((event) => event.data.messageId)).toEqual([
      'new-1',
      'new-2',
      'new-3',
    ]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'message.updated' }));

    unsubscribe();
  });

  it('returns the final state after reading all pages', async () => {
    const { provider } = providerWithPagedChanges();

    const result = await provider.syncMessages('account-1', {
      mailboxState: 'mailbox-1',
      emailObjectState: 'email-1',
    });

    expect(result.created).toEqual(['new-1', 'new-2', 'new-3']);
    expect(result.updated).toEqual(['changed-1']);
    expect(result.newEmailObjectState).toBe('email-3');
    expect(result.needsFullRefresh).toBe(false);
  });
});

describe('StalwartJMAPProvider full refresh emission', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    storage.readStorage.mockResolvedValue({
      mailboxState: 'mailbox-1',
      emailObjectState: 'email-1',
      savedAt: Date.now(),
    });
  });

  afterEach(() => {
    globalThis.__jmapSubscriptionEntries?.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  function subscribeForEvents(client: Record<string, unknown>) {
    const provider = new StalwartJMAPProvider();
    (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
      .fn()
      .mockResolvedValue(client);
    const events: Array<{ type: string; data: any }> = [];
    const unsubscribe = provider.subscribeToUpdates('account-1', (event) => {
      events.push(event);
    });
    return { events, unsubscribe };
  }

  function baseClient(overrides: Record<string, unknown>) {
    return {
      getSession: vi.fn().mockResolvedValue(SESSION),
      getMailboxChanges: vi.fn().mockResolvedValue({
        changed: [],
        destroyed: [],
        newState: 'mailbox-2',
        hasMoreChanges: false,
      }),
      getEmailChanges: vi.fn().mockResolvedValue({
        created: ['new-1'],
        updated: [],
        destroyed: [],
        newState: 'email-2',
        hasMoreChanges: false,
      }),
      getEmails: vi.fn(async (ids: string[]) =>
        ids.map((id) => ({ id, mailboxIds: { 'inbox-1': true } }))
      ),
      ...overrides,
    };
  }

  it('emits message.new already collected before a late Email/changes page cannot calculate changes', async () => {
    const getEmailChanges = vi
      .fn()
      .mockResolvedValueOnce({
        created: ['new-1'],
        updated: [],
        destroyed: [],
        newState: 'email-2',
        hasMoreChanges: true,
      })
      .mockResolvedValueOnce({ cannotCalculateChanges: true });
    const client = baseClient({
      getEmailChanges,
      request: vi.fn().mockResolvedValue({
        methodResponses: [['Email/get', { state: 'email-seed' }, '0']],
      }),
    });
    const { events, unsubscribe } = subscribeForEvents(client);

    await vi.advanceTimersByTimeAsync(0);

    expect(events.filter((event) => event.type === 'message.new').map((event) => event.data.messageId)).toEqual([
      'new-1',
    ]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'message.updated' }));
    unsubscribe();
  });

  it('emits message.new when Mailbox/changes cannot calculate changes', async () => {
    const client = baseClient({
      getMailboxChanges: vi.fn().mockResolvedValue({ cannotCalculateChanges: true }),
      getMailboxesWithState: vi.fn().mockResolvedValue({ mailboxes: [], state: 'mailbox-2' }),
    });
    const { events, unsubscribe } = subscribeForEvents(client);

    await vi.advanceTimersByTimeAsync(0);

    expect(events.filter((event) => event.type === 'message.new').map((event) => event.data.messageId)).toEqual([
      'new-1',
    ]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'message.updated' }));
    unsubscribe();
  });
});
