import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  verifyToken: vi.fn(),
  fetchImage: vi.fn(),
  getAttachment: vi.fn(),
  getAttachmentStream: vi.fn(),
  getProvider: vi.fn(),
  checkRateLimit: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/protected-message-content', () => ({ verifyImageResourceToken: mocks.verifyToken }));
vi.mock('@/lib/protected-image-fetcher', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/protected-image-fetcher')>();
  return { ...original, fetchProtectedImage: mocks.fetchImage };
});
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getProvider,
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock('@/lib/client-ip', () => ({ getClientIp: () => '203.0.113.10' }));
vi.mock('@/lib/logger', () => ({
  logger: { info: mocks.loggerInfo, warn: mocks.loggerWarn },
}));

import { GET } from '@/app/api/mail/resources/image/[token]/route';
import { MAX_INLINE_IMAGE_BYTES } from '@/lib/mail-request-limits';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8xWAAAAAElFTkSuQmCC',
  'base64',
);

function request() {
  return new NextRequest('https://app.example.test/api/mail/resources/image/signed-token');
}

function bytesStream(data: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
}

describe('protected image resource route', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.checkRateLimit.mockReturnValue({ allowed: true });
    mocks.getProvider.mockReturnValue({
      getAttachment: mocks.getAttachment,
      getAttachmentStream: mocks.getAttachmentStream,
    });
  });

  it('rejects a valid token from a different mailbox without fetching', async () => {
    mocks.verifyToken.mockReturnValue({
      v: 1, kind: 'external', accountId: 'account-2', messageId: 'message-1',
      url: 'https://images.example/a.png', expiresAt: Date.now() + 10_000,
    });
    const response = await GET(request(), { params: Promise.resolve({ token: 'signed-token' }) });
    expect(response.headers.get('X-HomeMail-Image-Status')).toBe('placeholder');
    expect(mocks.fetchImage).not.toHaveBeenCalled();
  });

  it('serves a validated external image with private cache policy', async () => {
    mocks.verifyToken.mockReturnValue({
      v: 1, kind: 'external', accountId: 'account-1', messageId: 'message-1',
      url: 'https://images.example/a.png', expiresAt: Date.now() + 10_000,
    });
    mocks.fetchImage.mockResolvedValue({ data: png, mime: 'image/png', cacheStatus: 'miss' });
    const imageRequest = request();
    const response = await GET(imageRequest, { params: Promise.resolve({ token: 'signed-token' }) });
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(
      'account-1:203.0.113.10',
      'image_resource',
      imageRequest,
      '203.0.113.10'
    );
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=600');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(mocks.fetchImage).toHaveBeenCalledWith('https://images.example/a.png');
  });

  it('loads cid data only through the session-scoped provider lookup', async () => {
    mocks.verifyToken.mockReturnValue({
      v: 1, kind: 'cid', accountId: 'account-1', messageId: 'message-1',
      attachmentId: 'blob-1', expiresAt: Date.now() + 10_000,
    });
    const openStream = vi.fn().mockResolvedValue(bytesStream(png));
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-1', filename: 'inline.png', mime: 'image/png', size: png.length, openStream,
    });
    const response = await GET(request(), { params: Promise.resolve({ token: 'signed-token' }) });
    expect(response.headers.get('X-HomeMail-Image-Status')).toBe('ok');
    expect(mocks.getProvider).toHaveBeenCalledWith('account-1');
    expect(mocks.getAttachmentStream).toHaveBeenCalledWith('account-1', 'message-1', 'blob-1');
    expect(mocks.getAttachment).not.toHaveBeenCalled();
    expect(openStream).toHaveBeenCalledTimes(1);
  });

  it('rejects an oversized cid attachment before opening the blob stream', async () => {
    mocks.verifyToken.mockReturnValue({
      v: 1, kind: 'cid', accountId: 'account-1', messageId: 'message-1',
      attachmentId: 'blob-big', expiresAt: Date.now() + 10_000,
    });
    const openStream = vi.fn();
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-big',
      filename: 'huge.png',
      mime: 'image/png',
      size: MAX_INLINE_IMAGE_BYTES + 1,
      openStream,
    });

    const response = await GET(request(), { params: Promise.resolve({ token: 'signed-token' }) });

    expect(response.headers.get('X-HomeMail-Image-Status')).toBe('placeholder');
    expect(openStream).not.toHaveBeenCalled();
    expect(mocks.getAttachment).not.toHaveBeenCalled();
  });

  it('stops reading a cid attachment once the stream exceeds the image limit', async () => {
    mocks.verifyToken.mockReturnValue({
      v: 1, kind: 'cid', accountId: 'account-1', messageId: 'message-1',
      attachmentId: 'blob-stream', expiresAt: Date.now() + 10_000,
    });
    let cancelled = false;
    let chunksDelivered = 0;
    const chunk = new Uint8Array(3 * 1024 * 1024);
    const oversized = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksDelivered += 1;
        if (chunksDelivered > 6) {
          controller.error(new Error('read past the image limit'));
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    mocks.getAttachmentStream.mockResolvedValue({
      id: 'blob-stream',
      filename: 'stream.png',
      mime: 'image/png',
      size: 0,
      openStream: vi.fn().mockResolvedValue(oversized),
    });

    const response = await GET(request(), { params: Promise.resolve({ token: 'signed-token' }) });

    expect(response.headers.get('X-HomeMail-Image-Status')).toBe('placeholder');
    expect(cancelled).toBe(true);
    expect(chunksDelivered).toBeLessThanOrEqual(4);
    expect(mocks.getAttachment).not.toHaveBeenCalled();
  });
});
