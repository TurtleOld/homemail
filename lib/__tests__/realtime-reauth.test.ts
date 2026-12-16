/**
 * Browser handling of the SSE reauthorization event.
 *
 * The login page is only reached after `/api/auth/me` has dropped the dead
 * session; navigating with the still-present cookie only bounces back to mail.
 */

import { describe, expect, it, vi } from 'vitest';
import { redirectToLoginAfterReauthorization } from '@/lib/realtime-reauth';

describe('redirectToLoginAfterReauthorization', () => {
  it('waits for /api/auth/me to clear the session before navigating', async () => {
    let resolveResponse: ((response: Response) => void) | undefined;
    const response = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    const fetchImpl = vi.fn(() => response);
    const assign = vi.fn();

    const pending = redirectToLoginAfterReauthorization('ru', { fetchImpl, assign });

    expect(fetchImpl).toHaveBeenCalledWith('/api/auth/me', { cache: 'no-store' });
    expect(assign).not.toHaveBeenCalled();

    resolveResponse?.(new Response(null, { status: 401 }));
    await pending;

    expect(assign).toHaveBeenCalledWith('/ru/login?redirect=%2Fru%2Fmail');
  });

  it('stays on the page when the session is still usable', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const assign = vi.fn();

    await redirectToLoginAfterReauthorization('en', { fetchImpl, assign });

    expect(assign).not.toHaveBeenCalled();
  });

  it('does not navigate when the session check fails in transport', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('network unavailable'));
    const assign = vi.fn();

    await redirectToLoginAfterReauthorization('en', { fetchImpl, assign });

    expect(assign).not.toHaveBeenCalled();
  });
});
