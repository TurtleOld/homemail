/**
 * Content-Type and Content-Disposition helpers for attachment downloads.
 *
 * Both values end up in response headers, so they have to stay safe for any
 * filename or MIME type an upstream mail server reports.
 */

// Types that browsers will NOT attempt to render inline. Anything not in this
// list is served as application/octet-stream to prevent MIME-type sniffing and
// accidental rendering of HTML/SVG/XML in our origin.
const SAFE_MIME_TYPES = new Set([
  'application/pdf',
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-tar',
  'application/json',
  'application/xml',
  'application/octet-stream',
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml', // Safe when served as attachment (not inline)
  'image/tiff',
  'image/bmp',
  'image/ico',
  'image/x-icon',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'video/mp4',
  'video/ogg',
  'video/webm',
  'video/mpeg',
  'text/plain',
  'text/csv',
  'text/calendar',
  'message/rfc822',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/rtf',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
]);

/**
 * Return a safe Content-Type for the attachment.
 *
 * HTML, XML, SVG-as-inline, and unknown types all become octet-stream so the
 * browser downloads rather than renders them. SVG is in the whitelist above
 * because it is served as an attachment (Content-Disposition: attachment), but
 * text/html is explicitly excluded.
 *
 * Args:
 *   raw: MIME type reported by the upstream server, optionally with parameters.
 *
 * Returns:
 *   The whitelisted MIME type, or "application/octet-stream".
 */
export function safeMime(raw: string): string {
  const base = raw.split(';')[0].trim().toLowerCase();
  // Never serve text/html, text/xml, application/xhtml+xml, etc. as themselves.
  if (
    base === 'text/html' ||
    base === 'text/xml' ||
    base === 'application/xhtml+xml' ||
    base === 'application/xml' && !SAFE_MIME_TYPES.has(base)
  ) {
    return 'application/octet-stream';
  }
  return SAFE_MIME_TYPES.has(base) ? base : 'application/octet-stream';
}

// Long enough for any real attachment name and short enough for a header.
const MAX_FILENAME_BYTES = 150;

/**
 * Sanitize a filename for use in a Content-Disposition header.
 *
 * Removes CR, LF, NUL, backslash, and double-quote (header injection vectors),
 * strips leading dots and whitespace, caps the UTF-8 length in whole code
 * points so neither a multi-byte character nor a surrogate pair is cut in half,
 * and falls back to "attachment" if nothing remains.
 *
 * Args:
 *   raw: Filename reported by the upstream server.
 *
 * Returns:
 *   A header-safe filename no longer than 150 UTF-8 bytes.
 */
export function sanitizeFilename(raw: string): string {
  const name = raw
    .normalize('NFC')
    .replace(/[\r\n\x00"\\]/g, '')
    .replace(/^\s*\.+/, '')
    .trim();

  let capped = '';
  for (const character of name) {
    if (Buffer.byteLength(capped + character, 'utf-8') > MAX_FILENAME_BYTES) break;
    capped += character;
  }

  return capped || 'attachment';
}
