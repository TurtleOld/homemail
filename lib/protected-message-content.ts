import crypto from 'node:crypto';
import type { Attachment, MessageDetail } from '@/lib/types';
import { isExternalImageSource, PROTECTED_IMAGE_PATH, resolveImageSource, sanitizeHtml } from '@/lib/sanitize';

const TOKEN_VERSION = 1;
const TOKEN_LIFETIME_MS = 15 * 60 * 1000;
const RESOURCE_PATH = PROTECTED_IMAGE_PATH;

export type ImageResourceTokenPayload =
  | {
      v: typeof TOKEN_VERSION;
      kind: 'external';
      accountId: string;
      messageId: string;
      url: string;
      expiresAt: number;
    }
  | {
      v: typeof TOKEN_VERSION;
      kind: 'cid';
      accountId: string;
      messageId: string;
      attachmentId: string;
      /** Content-ID of the part, so the client can turn the preview back into a cid link. */
      contentId?: string;
      expiresAt: number;
    };

type ImageResourceTokenInput =
  | Omit<Extract<ImageResourceTokenPayload, { kind: 'external' }>, 'v' | 'expiresAt'>
  | Omit<Extract<ImageResourceTokenPayload, { kind: 'cid' }>, 'v' | 'expiresAt'>;

type SigningEnvironment = Readonly<Record<string, string | undefined>>;

function signingKey(environment: SigningEnvironment = process.env): Buffer {
  const secret = environment.HOMEMAIL_IMAGE_SIGNING_SECRET || environment.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('Image resource signing requires a secret of at least 32 characters');
  }
  return crypto.createHmac('sha256', 'homemail-image-resource-key-v1')
    .update(secret)
    .digest();
}

export function signImageResourceToken(
  payload: ImageResourceTokenInput,
  options: { now?: number; environment?: SigningEnvironment } = {},
): string {
  const body: ImageResourceTokenPayload = {
    ...payload,
    v: TOKEN_VERSION,
    expiresAt: (options.now ?? Date.now()) + TOKEN_LIFETIME_MS,
  } as ImageResourceTokenPayload;
  const encoded = Buffer.from(JSON.stringify(body)).toString('base64url');
  const signature = crypto.createHmac('sha256', signingKey(options.environment))
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyImageResourceToken(
  token: string,
  options: { now?: number; environment?: SigningEnvironment } = {},
): ImageResourceTokenPayload | null {
  try {
    const [encoded, suppliedSignature, extra] = token.split('.');
    if (!encoded || !suppliedSignature || extra) return null;
    const expected = crypto.createHmac('sha256', signingKey(options.environment))
      .update(encoded)
      .digest();
    const supplied = Buffer.from(suppliedSignature, 'base64url');
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;

    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<ImageResourceTokenPayload>;
    if (
      payload.v !== TOKEN_VERSION ||
      typeof payload.accountId !== 'string' ||
      payload.accountId.length > 256 ||
      typeof payload.messageId !== 'string' ||
      payload.messageId.length > 512 ||
      typeof payload.expiresAt !== 'number' ||
      payload.expiresAt <= (options.now ?? Date.now())
    ) return null;
    if (payload.kind === 'external' && typeof payload.url === 'string' && payload.url.length <= 4096) {
      return payload as ImageResourceTokenPayload;
    }
    if (
      payload.kind === 'cid' &&
      typeof payload.attachmentId === 'string' &&
      payload.attachmentId.length <= 1024 &&
      (payload.contentId === undefined ||
        (typeof payload.contentId === 'string' && payload.contentId.length <= 512))
    ) {
      return payload as ImageResourceTokenPayload;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeContentId(value: string): string {
  // A malformed escape in a `cid:` reference must not break message rendering.
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    decoded = value;
  }
  return decoded.trim().replace(/^<|>$/g, '').toLowerCase();
}

function cidAttachment(source: string, attachments: Attachment[]): Attachment | undefined {
  if (!source.trim().toLowerCase().startsWith('cid:')) return undefined;
  const wanted = normalizeContentId(source.trim().slice(4));
  return attachments.find((attachment) =>
    attachment.contentId ? normalizeContentId(attachment.contentId) === wanted : false
  );
}

function externalImageUrl(source: string): string | null {
  const parsed = resolveImageSource(source);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) return null;
  parsed.hash = '';
  return parsed.href;
}

export function protectMessageForDelivery(
  message: MessageDetail,
  accountId: string,
  options: { remoteImagesEnabled: boolean; now?: number; environment?: SigningEnvironment },
): MessageDetail {
  if (!message.body.html) return message;

  const protectedHtml = sanitizeHtml(message.body.html, options.remoteImagesEnabled, (source) => {
    const attachment = cidAttachment(source, message.attachments);
    if (attachment) {
      const token = signImageResourceToken({
        kind: 'cid',
        accountId,
        messageId: message.id,
        attachmentId: attachment.id,
        ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
      }, options);
      return `${RESOURCE_PATH}${token}`;
    }

    if (!isExternalImageSource(source)) return source;
    // The sanitizer swaps a blocked external image for its placeholder.
    if (!options.remoteImagesEnabled) return source;

    const normalizedUrl = externalImageUrl(source);
    // An external image the proxy cannot take must not stay in the document.
    if (!normalizedUrl || normalizedUrl.length > 4096) return null;
    const token = signImageResourceToken({
      kind: 'external',
      accountId,
      messageId: message.id,
      url: normalizedUrl,
    }, options);
    return `${RESOURCE_PATH}${token}`;
  });

  return {
    ...message,
    body: { ...message.body, html: protectedHtml },
  };
}
