/**
 * Fallback loading of a message body bounds how much the provider buffers.
 *
 * When Email/get does not return body values, the provider downloads the body
 * blob. A blob far larger than any body has to stop at a fixed limit instead of
 * filling memory.
 */

import { describe, expect, it, vi } from 'vitest';
import { StalwartJMAPProvider } from '@/providers/stalwart-jmap/stalwart-provider';

const SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'jmap-account' },
  accounts: { 'jmap-account': {} },
};

const LIMIT_BYTES = 8 * 1024 * 1024;

function providerWithClient(client: unknown) {
  const provider = new StalwartJMAPProvider();
  (provider as unknown as { getClient: () => Promise<unknown> }).getClient = vi
    .fn()
    .mockResolvedValue(client);
  return provider;
}

function emailWithoutBodyValues() {
  return {
    id: 'message-1',
    threadId: 'thread-1',
    from: [{ email: 'sender@example.test' }],
    to: [{ email: 'user@example.test' }],
    subject: 'Fallback body',
    receivedAt: '2026-10-01T10:00:00Z',
    bodyStructure: {
      type: 'text/plain',
      partId: '1',
      blobId: 'body-blob',
    },
  };
}

describe('StalwartJMAPProvider fallback body loading', () => {
  it('loads a small fallback body', async () => {
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([emailWithoutBodyValues()]),
      downloadBlob: vi.fn().mockResolvedValue(new Response('plain body', { status: 200 })),
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.body.text).toBe('plain body');
  });

  it('stops loading a fallback body that exceeds the limit', async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    const oversized = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([emailWithoutBodyValues()]),
      downloadBlob: vi.fn().mockResolvedValue(new Response(oversized, { status: 200 })),
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.body.text).toBeUndefined();
    expect(cancelled).toBe(true);
  });

  it('rejects a fallback body whose declared length exceeds the limit', async () => {
    const downloadBlob = vi.fn().mockResolvedValue(
      new Response('ignored', {
        status: 200,
        headers: { 'Content-Length': String(LIMIT_BYTES + 1) },
      })
    );
    const provider = providerWithClient({
      getSession: vi.fn().mockResolvedValue(SESSION),
      getEmails: vi.fn().mockResolvedValue([emailWithoutBodyValues()]),
      downloadBlob,
    });

    const message = await provider.getMessage('account-1', 'message-1');

    expect(message?.body.text).toBeUndefined();
  });
});
