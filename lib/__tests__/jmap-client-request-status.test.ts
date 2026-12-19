/**
 * Failures of the JMAP client name the numeric status of the response.
 *
 * An HTTP/2 response carries no reason phrase, so an error message built from
 * `statusText` alone said nothing about a rejected credential and the OAuth
 * layer never refreshed the token behind it.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { JMAPClient } from '@/providers/stalwart-jmap/jmap-client';
import { isCredentialRejection } from '@/lib/oauth-errors';

/**
 * Builds a client whose session is stubbed.
 *
 * Returns:
 *   A client that never contacts a server for its session.
 */
function createClient(): JMAPClient {
  const client = new JMAPClient('http://stalwart:8080', 'secret', 'account');
  vi.spyOn(client, 'getSession').mockResolvedValue({
    apiUrl: 'http://stalwart:8080/jmap',
  } as never);
  return client;
}

/**
 * Answers the next HTTP call with an empty body and the given status.
 *
 * Args:
 *   status: Status the server reports; no reason phrase is sent, the way HTTP/2
 *     answers.
 */
function respondWith(status: number): void {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status, statusText: '' })));
}

/**
 * Runs one request and returns whatever it rejected with.
 *
 * Args:
 *   run: Request to perform.
 *
 * Returns:
 *   The rejection value.
 */
async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => {
      throw new Error('request resolved although the server rejected it');
    },
    (error: unknown) => error
  );
}

describe('JMAPClient request failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('names the numeric status of a 401 that carries no reason phrase', async () => {
    respondWith(401);
    const failure = await failureOf(() => createClient().request([['Mailbox/get', {}, '0']]));

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('JMAP request failed: 401');
    expect(isCredentialRejection(failure)).toBe(true);
  });

  it('names the numeric status of a 403 that carries no reason phrase', async () => {
    respondWith(403);
    const failure = await failureOf(() =>
      createClient().requestWithUsing([['SieveScript/get', {}, '0']], ['urn:ietf:params:jmap:core'])
    );

    expect((failure as Error).message).toBe('JMAP request failed: 403');
    expect(isCredentialRejection(failure)).toBe(true);
  });

  it('keeps the reason phrase when the server sends one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('', { status: 502, statusText: 'Bad Gateway' }))
    );
    const failure = await failureOf(() => createClient().request([['Mailbox/get', {}, '0']]));

    expect((failure as Error).message).toBe('JMAP request failed: 502 Bad Gateway');
  });

  it('does not treat an arbitrary message mentioning 401 or Unauthorized as a credential rejection', () => {
    expect(isCredentialRejection(new Error('Unauthorized: 401'))).toBe(false);
  });

  it('does not read a server failure as a rejected credential', async () => {
    respondWith(503);
    const failure = await failureOf(() => createClient().request([['Mailbox/get', {}, '0']]));

    expect(isCredentialRejection(failure)).toBe(false);
  });
});
