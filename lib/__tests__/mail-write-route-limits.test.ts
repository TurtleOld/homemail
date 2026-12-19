/**
 * Request boundaries of the Sieve and message-label routes.
 *
 * Oversized bodies are refused before the provider sees them, schemas bound
 * every accepted field, and each mutation spends a rate-limit token first.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getProvider: vi.fn(),
  checkRateLimit: vi.fn(),
  getSieveScripts: vi.fn(),
  createOrUpdateSieveScript: vi.fn(),
  deleteSieveScript: vi.fn(),
  validateSieveScript: vi.fn(),
  updateMessageKeywords: vi.fn(),
  removeKeywordFromMessages: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({ getMailProviderForAccount: mocks.getProvider }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));

import { DELETE, GET, POST as saveSieve } from '@/app/api/mail/sieve/route';
import { POST as validateSieve } from '@/app/api/mail/sieve/validate/route';
import { POST as updateLabels } from '@/app/api/mail/messages/[id]/labels/route';

/**
 * Builds a JSON POST request for a mail route.
 *
 * Args:
 *   path: Request path.
 *   body: JSON payload to send.
 *   headers: Additional request headers.
 *
 * Returns:
 *   The request handed to a route handler.
 */
function postRequest(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(`https://app.example.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('mail write route limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.checkRateLimit.mockReturnValue({ allowed: true, remaining: 99, resetAt: 0 });
    mocks.getProvider.mockReturnValue({
      getSieveScripts: mocks.getSieveScripts,
      createOrUpdateSieveScript: mocks.createOrUpdateSieveScript,
      deleteSieveScript: mocks.deleteSieveScript,
      validateSieveScript: mocks.validateSieveScript,
      updateMessageKeywords: mocks.updateMessageKeywords,
      removeKeywordFromMessages: mocks.removeKeywordFromMessages,
    });
    mocks.getSieveScripts.mockResolvedValue([]);
    mocks.createOrUpdateSieveScript.mockResolvedValue({ id: 'script-1' });
    mocks.validateSieveScript.mockResolvedValue({ valid: true });
    mocks.updateMessageKeywords.mockResolvedValue(undefined);
  });

  it('rejects an oversized Sieve script body before parsing it', async () => {
    const request = postRequest(
      '/api/mail/sieve',
      { content: 'keep;' },
      { 'content-length': '999999999' }
    );

    const response = await saveSieve(request);

    expect(response.status).toBe(413);
    expect(mocks.createOrUpdateSieveScript).not.toHaveBeenCalled();
  });

  it('rejects a Sieve script above the content limit', async () => {
    const response = await saveSieve(
      postRequest('/api/mail/sieve', { content: 'x'.repeat(600 * 1024) })
    );

    expect(response.status).toBe(400);
    expect(mocks.createOrUpdateSieveScript).not.toHaveBeenCalled();
  });

  it('rate limits Sieve script mutations and listing', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const saveRequest = postRequest('/api/mail/sieve', { content: 'keep;' });
    const listRequest = new NextRequest('https://app.example.test/api/mail/sieve');
    const deleteRequest = new NextRequest('https://app.example.test/api/mail/sieve?id=script-1', {
      method: 'DELETE',
    });

    expect((await saveSieve(saveRequest)).status).toBe(429);
    expect((await GET(listRequest)).status).toBe(429);
    expect((await DELETE(deleteRequest)).status).toBe(429);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      'account-1:unknown',
      'api',
      saveRequest,
      'unknown'
    );
    expect(mocks.createOrUpdateSieveScript).not.toHaveBeenCalled();
    expect(mocks.deleteSieveScript).not.toHaveBeenCalled();
  });

  it('rejects an oversized script validation body before parsing it', async () => {
    const request = postRequest(
      '/api/mail/sieve/validate',
      { content: 'keep;' },
      { 'content-length': '999999999' }
    );

    const response = await validateSieve(request);

    expect(response.status).toBe(413);
    expect(mocks.validateSieveScript).not.toHaveBeenCalled();
  });

  it('rejects a script above the validation content limit', async () => {
    const response = await validateSieve(
      postRequest('/api/mail/sieve/validate', { content: 'x'.repeat(600 * 1024) })
    );

    expect(response.status).toBe(400);
    expect(mocks.validateSieveScript).not.toHaveBeenCalled();
  });

  it('rate limits script validation', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const request = postRequest('/api/mail/sieve/validate', { content: 'keep;' });

    const response = await validateSieve(request);

    expect(response.status).toBe(429);
    expect(mocks.validateSieveScript).not.toHaveBeenCalled();
  });

  it('rejects an oversized message label body before parsing it', async () => {
    const request = postRequest(
      '/api/mail/messages/message-1/labels',
      { addLabelIds: ['label-1'] },
      { 'content-length': '999999999' }
    );

    const response = await updateLabels(request, {
      params: Promise.resolve({ id: 'message-1' }),
    });

    expect(response.status).toBe(413);
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();
  });

  it('rejects label id lists above the schema limit', async () => {
    const labelIds = Array.from({ length: 501 }, (_, index) => `label-${index}`);
    const response = await updateLabels(
      postRequest('/api/mail/messages/message-1/labels', { addLabelIds: labelIds }),
      { params: Promise.resolve({ id: 'message-1' }) }
    );

    expect(response.status).toBe(400);
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();
  });

  it('rate limits a message label update', async () => {
    mocks.checkRateLimit.mockReturnValue({ allowed: false, remaining: 0, resetAt: 1234 });
    const request = postRequest('/api/mail/messages/message-1/labels', {
      addLabelIds: ['label-1'],
    });

    const response = await updateLabels(request, {
      params: Promise.resolve({ id: 'message-1' }),
    });

    expect(response.status).toBe(429);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      'account-1:unknown',
      'api',
      request,
      'unknown'
    );
    expect(mocks.updateMessageKeywords).not.toHaveBeenCalled();
  });
});
