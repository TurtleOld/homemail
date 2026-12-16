/**
 * A rejected OAuth grant stops the provider's polling loop and tells the
 * subscriber to reauthorize instead of repeating the failed request.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';
import { OAuthReauthorizationRequiredError } from '@/lib/oauth-errors';

describe('StalwartJMAPProvider subscription reauthorization', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stops polling and emits a reauthorization event', async () => {
    vi.useFakeTimers();
    const provider = new StalwartJMAPProvider();
    const syncMessages = vi
      .fn()
      .mockRejectedValue(new OAuthReauthorizationRequiredError());
    (provider as unknown as { syncMessages: typeof syncMessages }).syncMessages = syncMessages;
    const events: Array<{ type: string; data: any }> = [];

    const unsubscribe = provider.subscribeToUpdates('account-1', (event) => {
      events.push(event);
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'oauth.reauthorization_required',
        data: expect.objectContaining({ requiresOAuth: true }),
      }),
    ]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncMessages).toHaveBeenCalledTimes(1);

    unsubscribe();
  });
});
