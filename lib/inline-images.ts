/**
 * Inline image plumbing shared by the composer.
 *
 * The editor needs a previewable source for an image while the message itself
 * must reference it through `cid:` so the sent MIME parts match the HTML. These
 * helpers own the conversion between the two and the preview lookup on reopen.
 */

import type { DraftAttachment } from '@/lib/types';
import { MAX_INLINE_IMAGE_BYTES } from '@/lib/mail-request-limits';

export { MAX_INLINE_IMAGE_BYTES };

/** Raster image types the protected image pipeline can validate and serve. */
export const INLINE_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
] as const;

const ALLOWED_INLINE_IMAGE_MIME = new Set<string>(INLINE_IMAGE_MIME_TYPES);
const PROTECTED_IMAGE_PREFIX = '/api/mail/resources/image/';
const INLINE_CONTENT_ID_PATTERN = /^[A-Za-z0-9@._+-]+$/;

/**
 * Tells whether a Content-ID is safe to place in a MIME header and markup.
 *
 * RFC 5322 allows a wider character set than HTML attributes can carry safely,
 * so quotes, angle brackets and whitespace are excluded.
 *
 * Args:
 *   value: Content-ID without surrounding brackets.
 *
 * Returns:
 *   True when the value is composed of safe Content-ID characters.
 */
export function isSafeInlineContentId(value: string): boolean {
  return INLINE_CONTENT_ID_PATTERN.test(value);
}

/**
 * Tells whether an image type may be embedded in a message body.
 *
 * Args:
 *   mime: MIME type reported by the browser or the composer.
 *
 * Returns:
 *   True for a raster image type the image pipeline serves.
 */
export function isAllowedInlineImageMime(mime: string | null | undefined): boolean {
  if (!mime) return false;
  return ALLOWED_INLINE_IMAGE_MIME.has(mime.trim().toLowerCase());
}

/**
 * Tells whether an inline image fits the shared inline image size limit.
 *
 * Args:
 *   size: Image content size in bytes.
 *
 * Returns:
 *   True when the image is within the limit accepted by the APIs and viewer.
 */
export function isInlineImageSizeAllowed(size: number): boolean {
  return size <= MAX_INLINE_IMAGE_BYTES;
}

/**
 * Creates a globally unique Content-ID value without angle brackets.
 *
 * Returns:
 *   The Content-ID to use for an inline part and its `cid:` reference.
 */
export function createInlineContentId(): string {
  const random =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random()
          .toString(36)
          .slice(2)}`;
  return `inline-${random}@homemail`;
}

/**
 * Builds the preview source of an inline attachment held in the composer.
 *
 * Args:
 *   mime: Image MIME type.
 *   data: Base64 image content.
 *
 * Returns:
 *   A data URL the editor can render.
 */
export function inlineImagePreviewSrc(mime: string, data: string): string {
  return `data:${mime};base64,${data}`;
}

/**
 * Normalizes a Content-ID for comparisons.
 *
 * Args:
 *   value: Content-ID with or without angle brackets.
 *
 * Returns:
 *   Lowercase Content-ID without surrounding brackets.
 */
export function normalizeInlineContentId(value: string): string {
  return stripContentIdBrackets(value).toLowerCase();
}

function stripContentIdBrackets(value: string): string {
  let trimmed = value.trim();
  if (trimmed.startsWith('<')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('>')) trimmed = trimmed.slice(0, -1);
  return trimmed;
}

type ProtectedImagePayload = {
  kind?: string;
  contentId?: string;
  attachmentId?: string;
};

/**
 * Reads the unsigned payload of a HomeMail protected image path.
 *
 * The value is only used to choose a `cid:` reference; the route still verifies
 * the signature before serving the bytes.
 */
function sourcePathname(source: string): string | null {
  const trimmed = source.trim();
  if (!trimmed || /^(data|cid):/i.test(trimmed)) return null;
  try {
    return new URL(trimmed, 'http://local').pathname;
  } catch {
    return null;
  }
}

function protectedImagePath(source: string): string | null {
  const pathname = sourcePathname(source);
  return pathname?.startsWith(PROTECTED_IMAGE_PREFIX) ? pathname : null;
}

function protectedImagePayload(source: string): ProtectedImagePayload | undefined {
  const pathname = protectedImagePath(source);
  if (!pathname) return undefined;
  const match = pathname
    .slice(PROTECTED_IMAGE_PREFIX.length)
    .match(/^([A-Za-z0-9_-]+)\./);
  if (!match) return undefined;
  try {
    const encoded = match[1]!;
    const padded = encoded
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(encoded.length / 4) * 4, '=');
    const parsed = JSON.parse(atob(padded)) as ProtectedImagePayload;
    if (parsed?.kind !== 'cid') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function isInlineAttachment(attachment: DraftAttachment): boolean {
  return attachment.disposition === 'inline';
}

/**
 * Escapes a value for placement inside a quoted HTML attribute.
 *
 * Args:
 *   value: Attribute value to write.
 *
 * Returns:
 *   The value with markup-significant characters encoded.
 */
function escapeAttributeValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Finds the end of an HTML comment that starts at `start`.
 *
 * Args:
 *   html: Document or fragment to scan.
 *   start: Index of the opening `<!--`.
 *
 * Returns:
 *   Index just past the comment, or the document length when unclosed.
 */
function findHtmlCommentEnd(html: string, start: number): number {
  let index = start + 4;
  if (html[index] === '>') return index + 1;
  if (html[index] === '-' && html[index + 1] === '>') return index + 2;
  for (; index < html.length; index += 1) {
    if (html.startsWith('-->', index)) return index + 3;
    if (html.startsWith('--!>', index)) return index + 4;
  }
  return html.length;
}

/**
 * Finds the end of a tag while respecting quoted attribute values.
 *
 * A `>` inside an attribute value does not close the tag, so an attribute such
 * as `alt=">"` cannot truncate the tag before its real attributes are read.
 * A quote opens a quoted value only at the start of an attribute value after
 * `=` and optional whitespace; a quote inside an unquoted value is part of it.
 *
 * Args:
 *   html: Document or fragment to scan.
 *   from: Index just after the tag name.
 *
 * Returns:
 *   The index just past the closing `>`, or the document length when unclosed.
 */
function findTagEnd(html: string, from: number): number {
  let quote: string | null = null;
  let awaitingValue = false;
  let inUnquotedValue = false;
  for (let index = from; index < html.length; index += 1) {
    const character = html[index]!;
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (inUnquotedValue) {
      if (/\s/.test(character)) {
        inUnquotedValue = false;
      } else if (character === '>') {
        return index + 1;
      }
      continue;
    }
    if (awaitingValue) {
      if (/\s/.test(character)) continue;
      awaitingValue = false;
      if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '>') {
        return index + 1;
      } else {
        inUnquotedValue = true;
      }
      continue;
    }
    if (character === '=') {
      awaitingValue = true;
    } else if (character === '>') {
      return index + 1;
    }
  }
  return html.length;
}

/**
 * Finds the next `<img` start tag, skipping comments and other tags.
 *
 * Skipping whole tokens keeps markup inside comments or quoted attributes from
 * being mistaken for an image tag and swallowing the real tag that follows.
 *
 * Args:
 *   html: Document or fragment to scan.
 *   from: Index to start searching at.
 *
 * Returns:
 *   The tag's start and end range, or null when no tag remains.
 */
function findNextImgTag(html: string, from: number): { start: number; end: number } | null {
  let index = html.indexOf('<', from);
  while (index !== -1) {
    if (html.startsWith('<!--', index)) {
      const commentEnd = findHtmlCommentEnd(html, index);
      index = commentEnd >= html.length ? -1 : html.indexOf('<', commentEnd);
      continue;
    }

    const next = html[index + 1];
    if (next === undefined) return null;
    if (next === '!' || next === '?') {
      const close = html.indexOf('>', index + 2);
      index = close === -1 ? -1 : html.indexOf('<', close + 1);
      continue;
    }
    if (next === '/') {
      const tagEnd = findTagEnd(html, index + 2);
      index = tagEnd >= html.length ? -1 : html.indexOf('<', tagEnd);
      continue;
    }
    if (!/[A-Za-z]/.test(next)) {
      index = html.indexOf('<', index + 1);
      continue;
    }

    let nameEnd = index + 2;
    while (nameEnd < html.length && !/[\t\n\f\r />]/.test(html[nameEnd]!)) {
      nameEnd += 1;
    }
    const tagName = html.slice(index + 1, nameEnd).toLowerCase();
    const tagEnd = findTagEnd(html, nameEnd);
    if (tagName === 'img') {
      return { start: index, end: tagEnd };
    }
    index = tagEnd >= html.length ? -1 : html.indexOf('<', tagEnd);
  }
  return null;
}

/**
 * Rewrites every `<img` tag using a parser that understands quoted values.
 *
 * Args:
 *   html: Document or fragment to scan.
 *   replacer: Returns the replacement for one complete tag.
 *
 * Returns:
 *   The rewritten markup.
 */
function rewriteImgTags(html: string, replacer: (tag: string) => string): string {
  let result = '';
  let cursor = 0;
  while (cursor < html.length) {
    const tag = findNextImgTag(html, cursor);
    if (!tag) {
      result += html.slice(cursor);
      break;
    }
    result += html.slice(cursor, tag.start);
    result += replacer(html.slice(tag.start, tag.end));
    cursor = tag.end;
  }
  return result;
}

/**
 * Finds an attribute by reading complete tokens in order.
 *
 * The HTML tokenizer treats `/` in the before-attribute-name state as a
 * separator, so `<img/src=...>` carries the same attribute as `<img src=...>`.
 *
 * Args:
 *   tag: An image start tag.
 *   name: Lowercase attribute name to find.
 *
 * Returns:
 *   The attribute's source range, spelling, value, and quote, if present.
 */
function findImgAttribute(tag: string, name: string) {
  const token = /([\t\n\f\r /]*)([^\t\n\f\r />][^\t\n\f\r /=>]*)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'<>]+)))?/y;
  token.lastIndex = 4;

  for (let match = token.exec(tag); match; match = token.exec(tag)) {
    const [, separators, attrName, doubleQuoted, singleQuoted, unquoted] = match;
    if (attrName!.toLowerCase() !== name) continue;

    return {
      start: match.index,
      end: token.lastIndex,
      prefix: separators,
      name: attrName!,
      value: doubleQuoted ?? singleQuoted ?? unquoted,
      quote: singleQuoted === undefined ? '"' : "'",
    };
  }
  return undefined;
}

function readAttribute(tag: string, name: string): string | undefined {
  return findImgAttribute(tag, name)?.value;
}

function removeAttribute(tag: string, name: string): string {
  const attribute = findImgAttribute(tag, name);
  return attribute ? tag.slice(0, attribute.start) + tag.slice(attribute.end) : tag;
}

function writeSrcAttribute(tag: string, src: string): string {
  const escaped = escapeAttributeValue(src);
  const attribute = findImgAttribute(tag, 'src');
  if (!attribute) return tag.replace(/<img\b/i, `<img src="${escaped}"`);

  const { start, end, prefix, name, quote } = attribute;
  return `${tag.slice(0, start)}${prefix}${name}=${quote}${escaped}${quote}${tag.slice(end)}`;
}

function isInternalOrDataImageSource(source: string): boolean {
  const trimmed = source.trim();
  return /^data:/i.test(trimmed) || protectedImagePath(trimmed) !== null;
}

/**
 * Rewrites one HTML document against the inline attachments it references.
 *
 * Matching checks the editor's `data-cid` marker first, so two identical image
 * files with the same preview data URL cannot be swapped. Internal protected
 * paths and raw `data:` URLs without a matching inline part are removed instead
 * of leaking into the outgoing message.
 *
 * Args:
 *   html: Editor HTML of the message body.
 *   attachments: Attachments held by the composer.
 *
 * Returns:
 *   The rewritten HTML and the inline attachments it references.
 */
function resolveInlineHtml(
  html: string,
  attachments: DraftAttachment[]
): { html: string; referenced: Set<DraftAttachment> } {
  const referenced = new Set<DraftAttachment>();
  if (!/<img\b/i.test(html)) return { html, referenced };

  const inline = attachments.filter((attachment) => isInlineAttachment(attachment));
  const byContentId = new Map<string, DraftAttachment>();
  const cidByContentId = new Map<string, string>();
  const bySource = new Map<string, DraftAttachment>();
  const byBlobId = new Map<string, DraftAttachment>();

  for (const attachment of inline) {
    if (!attachment.contentId) continue;
    const bare = stripContentIdBrackets(attachment.contentId);
    if (!bare || !isSafeInlineContentId(bare)) continue;
    const normalized = bare.toLowerCase();
    byContentId.set(normalized, attachment);
    cidByContentId.set(normalized, `cid:${bare}`);
    if (attachment.blobId) byBlobId.set(attachment.blobId, attachment);
    const sources = new Set<string>();
    if (attachment.previewSrc) sources.add(attachment.previewSrc);
    if (attachment.data) sources.add(inlineImagePreviewSrc(attachment.mime, attachment.data));
    for (const source of sources) {
      if (!bySource.has(source)) bySource.set(source, attachment);
    }
  }

  const resolved = rewriteImgTags(html, (tag) => {
    const dataCid = readAttribute(tag, 'data-cid');
    const src = readAttribute(tag, 'src') ?? '';
    let match: DraftAttachment | undefined;

    if (dataCid) match = byContentId.get(normalizeInlineContentId(dataCid));
    if (!match && src) {
      match = bySource.get(src);
      if (!match) {
        const payload = protectedImagePayload(src);
        if (payload?.contentId) {
          match = byContentId.get(normalizeInlineContentId(payload.contentId));
        } else if (payload?.attachmentId) {
          match = byBlobId.get(payload.attachmentId);
        }
      }
      if (!match && /^cid:/i.test(src.trim())) {
        match = byContentId.get(normalizeInlineContentId(src.trim().slice(4)));
      }
    }

    if (match) {
      const contentId = match.contentId ? stripContentIdBrackets(match.contentId) : '';
      if (contentId) {
        const cid = cidByContentId.get(contentId.toLowerCase()) ?? `cid:${contentId}`;
        referenced.add(match);
        return removeAttribute(writeSrcAttribute(tag, cid), 'data-cid');
      }
    }

    if (src && isInternalOrDataImageSource(src)) {
      return '';
    }
    return removeAttribute(tag, 'data-cid');
  });

  return { html: resolved, referenced };
}

/**
 * Rewrites inline image preview sources back to their `cid:` references.
 *
 * The stored draft and the outgoing MIME parts must reference the attachment
 * by Content-ID, while the editor works with a previewable source. Raw data
 * URLs and internal preview paths without a backing inline part are removed.
 *
 * Args:
 *   html: Editor HTML of the message body.
 *   attachments: Attachments held by the composer.
 *
 * Returns:
 *   HTML with each inline image pointing at its `cid:` reference.
 */
export function resolveInlineImageSources(html: string, attachments: DraftAttachment[]): string {
  return resolveInlineHtml(html, attachments).html;
}

/**
 * Prepares the outgoing body and attachment list of a message.
 *
 * Only inline parts referenced by the current document travel; removing an
 * image from the body therefore drops its part and frees its limit.
 *
 * Args:
 *   html: Editor HTML of the message body.
 *   attachments: Attachments held by the composer.
 *
 * Returns:
 *   HTML with `cid:` references and the attachments to send.
 */
export function prepareOutgoingInlineImages<T extends DraftAttachment>(
  html: string,
  attachments: T[]
): { html: string; attachments: T[] } {
  const resolved = resolveInlineHtml(html, attachments);
  return {
    html: resolved.html,
    attachments: attachments.filter(
      (attachment) => !isInlineAttachment(attachment) || resolved.referenced.has(attachment)
    ),
  };
}

/**
 * Returns the attachments of a document without unreferenced inline parts.
 *
 * Args:
 *   html: Editor HTML of the message body.
 *   attachments: Attachments held by the composer.
 *
 * Returns:
 *   Regular attachments plus the inline parts referenced by the HTML.
 */
export function pruneUnreferencedInlineAttachments<T extends DraftAttachment>(
  html: string,
  attachments: T[]
): T[] {
  return prepareOutgoingInlineImages(html, attachments).attachments;
}

/**
 * Updates preview sources of inline images in an HTML snapshot.
 *
 * Args:
 *   html: HTML containing image tags with previous preview sources.
 *   replacements: Content-ID to refreshed preview source.
 *
 * Returns:
 *   HTML with refreshed preview sources.
 */
export function refreshInlinePreviewSources(
  html: string,
  replacements: Map<string, string>
): string {
  if (replacements.size === 0) return html;
  const byContentId = new Map<string, string>();
  for (const [contentId, source] of replacements) {
    byContentId.set(normalizeInlineContentId(contentId), source);
  }
  return rewriteImgTags(html, (tag) => {
    const dataCid = readAttribute(tag, 'data-cid');
    if (!dataCid) return tag;
    const next = byContentId.get(normalizeInlineContentId(dataCid));
    if (!next) return tag;
    const current = readAttribute(tag, 'src');
    return current === escapeAttributeValue(next) || current === next
      ? tag
      : writeSrcAttribute(tag, next);
  });
}

/**
 * Adds editor-only `data-cid` markers to restored inline images.
 *
 * Args:
 *   html: Draft HTML delivered to the editor.
 *   attachments: Attachments restored from the draft message.
 *
 * Returns:
 *   HTML whose inline image tags identify their attachment by content id.
 */
export function annotateInlineImageCids(
  html: string,
  attachments: DraftAttachment[]
): string {
  if (!/<img\b/i.test(html)) return html;
  const byContentId = new Map<string, string>();
  const bySource = new Map<string, string>();
  const byBlobId = new Map<string, string>();

  for (const attachment of attachments) {
    if (!isInlineAttachment(attachment) || !attachment.contentId) continue;
    const bare = stripContentIdBrackets(attachment.contentId);
    if (!bare || !isSafeInlineContentId(bare)) continue;
    const normalized = bare.toLowerCase();
    byContentId.set(normalized, bare);
    if (attachment.blobId) byBlobId.set(attachment.blobId, bare);
    const sources = new Set<string>();
    if (attachment.previewSrc) sources.add(attachment.previewSrc);
    if (attachment.data) sources.add(inlineImagePreviewSrc(attachment.mime, attachment.data));
    for (const source of sources) {
      if (!bySource.has(source)) bySource.set(source, bare);
    }
  }

  return rewriteImgTags(html, (tag) => {
    if (readAttribute(tag, 'data-cid')) return tag;
    const src = readAttribute(tag, 'src') ?? '';
    let bare: string | undefined;
    if (src) {
      bare = bySource.get(src);
      if (!bare) {
        const payload = protectedImagePayload(src);
        if (payload?.contentId) {
          bare = byContentId.get(normalizeInlineContentId(payload.contentId));
        } else if (payload?.attachmentId) {
          bare = byBlobId.get(payload.attachmentId);
        }
      }
      if (!bare && /^cid:/i.test(src.trim())) {
        bare = byContentId.get(normalizeInlineContentId(src.trim().slice(4)));
      }
    }
    if (!bare) return tag;
    return tag.replace(/<img\b/i, `<img data-cid="${escapeAttributeValue(bare)}"`);
  });
}

/**
 * Replaces inline image preview sources on restored attachments.
 *
 * Opening a draft gives the composer protected image paths, while the restored
 * attachment rows only carry their blob ids and content ids.
 *
 * Args:
 *   html: Draft HTML delivered to the editor.
 *   attachments: Attachments restored from the draft message.
 *
 * Returns:
 *   Attachments with the preview source of each inline row filled in.
 */
export function attachInlineImagePreviews<T extends DraftAttachment>(
  html: string,
  attachments: T[]
): T[] {
  const byContentId = new Map<string, string>();
  const byAttachmentId = new Map<string, string>();

  rewriteImgTags(html, (tag) => {
    const src = readAttribute(tag, 'src');
    if (src) {
      const payload = protectedImagePayload(src);
      if (payload?.contentId) {
        byContentId.set(normalizeInlineContentId(payload.contentId), src);
      } else if (payload?.attachmentId) {
        byAttachmentId.set(payload.attachmentId, src);
      }
    }
    return tag;
  });

  let changed = false;
  const restored = attachments.map((attachment) => {
    if (!isInlineAttachment(attachment)) return attachment;
    if (attachment.previewSrc || !attachment.contentId) return attachment;
    const bare = stripContentIdBrackets(attachment.contentId);
    if (!isSafeInlineContentId(bare)) return attachment;
    const previewSrc =
      byContentId.get(bare.toLowerCase()) ??
      (attachment.blobId ? byAttachmentId.get(attachment.blobId) : undefined);
    if (!previewSrc) return attachment;
    changed = true;
    return { ...attachment, previewSrc };
  });

  return changed ? restored : attachments;
}

function extensionForMime(mime: string): string {
  switch (mime.toLowerCase()) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    case 'image/avif':
      return 'avif';
    default:
      return 'bin';
  }
}

function parseBase64DataImage(
  source: string
): { mime: string; bytes: Uint8Array<ArrayBuffer>; base64: string } | null {
  const match = source.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]*)$/i);
  if (!match) return null;
  try {
    const cleaned = match[2]!.replace(/\s/g, '');
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    // Re-encoding pads the value to a multiple of four so the wire schema,
    // which requires padded base64, accepts pasted images without padding.
    const base64 = btoa(binary);
    return { mime: match[1]!.toLowerCase(), bytes, base64 };
  } catch {
    return null;
  }
}

/**
 * Tells whether pasted HTML already carries an image as a data URL.
 *
 * Args:
 *   html: HTML offered by the clipboard.
 *
 * Returns:
 *   True when an image tag references a `data:image/...` source.
 */
export function containsPastedDataImage(html: string): boolean {
  let found = false;
  rewriteImgTags(html, (tag) => {
    if (/^data:image\//i.test(readAttribute(tag, 'src')?.trim() ?? '')) {
      found = true;
    }
    return tag;
  });
  return found;
}

export interface PastedInlineImage {
  contentId: string;
  filename: string;
  mime: string;
  base64: string;
  previewSrc: string;
  size: number;
}

/**
 * Converts pasted data image tags into editor-ready inline image tags.
 *
 * Each accepted image keeps its place in the pasted HTML and receives a
 * `data-cid` marker, so the editor and outgoing body preserve text/image order.
 *
 * Args:
 *   html: HTML offered by the clipboard or drag payload.
 *   options: Optional acceptance check for each parsed image.
 *
 * Returns:
 *   The rewritten HTML, accepted images and whether anything changed.
 */
export function preparePastedHtmlInlineImages(
  html: string,
  options: { acceptImage?: (image: PastedInlineImage) => boolean } = {}
): { html: string; images: PastedInlineImage[]; changed: boolean } {
  const images: PastedInlineImage[] = [];
  let changed = false;

  const rewritten = rewriteImgTags(html, (tag) => {
    const src = readAttribute(tag, 'src')?.trim() ?? '';
    if (/^data:image\//i.test(src)) {
      const parsed = parseBase64DataImage(src);
      if (!parsed) {
        changed = true;
        return '';
      }
      const alt = readAttribute(tag, 'alt')?.trim();
      const filename =
        alt && alt.length <= 255 ? alt : `pasted-image.${extensionForMime(parsed.mime)}`;
      const contentId = createInlineContentId();
      const previewSrc = `data:${parsed.mime};base64,${parsed.base64}`;
      const image: PastedInlineImage = {
        contentId,
        filename,
        mime: parsed.mime,
        base64: parsed.base64,
        previewSrc,
        size: parsed.bytes.length,
      };
      if (options.acceptImage && !options.acceptImage(image)) {
        changed = true;
        return '';
      }
      images.push(image);
      changed = true;
      const next = removeAttribute(tag, 'data-cid');
      return writeSrcAttribute(next, previewSrc).replace(
        /<img\b/i,
        `<img data-cid="${escapeAttributeValue(contentId)}"`
      );
    }
    if (isInternalOrDataImageSource(src)) {
      changed = true;
      return '';
    }
    return tag;
  });

  return { html: rewritten, images, changed };
}

/**
 * Extracts pasted data images as files and removes unsafe image tags.
 *
 * Data images travel through the same MIME, size and limit checks as picked
 * files; internal HomeMail preview paths cannot be pasted into a draft body.
 *
 * Args:
 *   html: HTML offered by the clipboard or drag payload.
 *
 * Returns:
 *   Image files to insert and the remaining HTML without unsafe image tags.
 */
export function extractInlineImageFilesFromHtml(html: string): {
  files: File[];
  html: string;
} {
  const files: File[] = [];
  const cleaned = rewriteImgTags(html, (tag) => {
    const src = readAttribute(tag, 'src')?.trim() ?? '';
    if (/^data:image\//i.test(src)) {
      const parsed = parseBase64DataImage(src);
      if (parsed) {
        const alt = readAttribute(tag, 'alt')?.trim();
        const filename =
          alt && alt.length <= 255 ? alt : `pasted-image.${extensionForMime(parsed.mime)}`;
        files.push(new File([parsed.bytes], filename, { type: parsed.mime }));
      }
      return '';
    }
    if (protectedImagePath(src)) return '';
    return tag;
  });

  return { files, html: cleaned };
}

/**
 * Removes image tags with raw data URLs or internal HomeMail paths.
 *
 * Args:
 *   html: Pasted HTML before the editor parses it.
 *
 * Returns:
 *   HTML without unsafe inline image sources.
 */
export function stripUnsafeInlineImageTags(html: string): string {
  return rewriteImgTags(html, (tag) => {
    const src = readAttribute(tag, 'src')?.trim() ?? '';
    return isInternalOrDataImageSource(src) ? '' : tag;
  });
}
