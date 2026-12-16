import DOMPurify from 'isomorphic-dompurify';

const ALLOWED_TAGS = [
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'u',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'blockquote',
  'code',
  'pre',
  'a',
  'img',
  'div',
  'span',
  'table',
  'thead',
  'tbody',
  'tr',
  'td',
  'th',
];

// Allow 'style' but restrict it to safe CSS properties via DOMPurify hooks below.
// This preserves email layout (width, padding, text-align) while blocking
// dangerous properties (url(), expression(), -moz-binding, etc.).
// No `class`: email utility classes could restyle or overlay the application UI.
const ALLOWED_ATTR = ['href', 'src', 'alt', 'title', 'target', 'rel', 'style', 'width', 'height', 'align', 'valign', 'cellpadding', 'cellspacing', 'bgcolor', 'colspan', 'rowspan'];

// All event-handler attributes (on*) are forbidden at the DOMPurify level.
const FORBIDDEN_ATTR = [
  'onerror',
  'onload',
  'onclick',
  'onmouseover',
  'onmouseout',
  'onmouseenter',
  'onmouseleave',
  'onfocus',
  'onblur',
  'onchange',
  'oninput',
  'onsubmit',
  'onkeydown',
  'onkeyup',
  'onkeypress',
  'oncopy',
  'oncut',
  'onpaste',
  'oncontextmenu',
  'ondblclick',
  'ondragstart',
  'formaction',
  'action',
  'xlink:href',
];

// Tags that can be used for phishing / resource loading even if they somehow
// get past ALLOWED_TAGS (belt-and-suspenders).
const FORBIDDEN_TAGS = [
  'script',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'button',
  'base',
  'meta',
  'link',
  'noscript',
  'frame',
  'frameset',
  'applet',
  'svg',
  'math',
  'template',
  'slot',
];

// Safe CSS properties allowed in inline styles.  Anything not on this list
// is stripped, which blocks url(), expression(), -moz-binding, etc.
const SAFE_CSS_PROPERTIES = new Set([
  'color', 'background-color', 'background',
  'font-size', 'font-weight', 'font-style', 'font-family', 'font',
  'text-align', 'text-decoration', 'text-transform', 'text-indent',
  'line-height', 'letter-spacing', 'word-spacing', 'white-space', 'word-break', 'word-wrap', 'overflow-wrap',
  'vertical-align',
  'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-width', 'border-style', 'border-color', 'border-radius',
  'border-collapse', 'border-spacing',
  'display', 'float', 'clear', 'overflow', 'overflow-x', 'overflow-y',
  'list-style', 'list-style-type',
  'table-layout',
  'box-sizing',
  'opacity',
]);

// Anything that can reach the network from CSS: url(), the image-set()/image()
// functions that load a resource implicitly, and absolute or protocol-relative
// URLs given directly as a value.
const DANGEROUS_CSS_VALUE =
  /url\s*\(|image-set\s*\(|-webkit-image-set\s*\(|image\s*\(|expression\s*\(|import\s|javascript:|https?:|\/\/|\\|@import/i;

function sanitizeCssValue(value: string): string {
  if (DANGEROUS_CSS_VALUE.test(value)) return '';
  return value;
}

function sanitizeInlineStyle(styleStr: string): string {
  const parts: string[] = [];
  // Split on semicolons, handling simple cases
  for (const decl of styleStr.split(';')) {
    const colonIdx = decl.indexOf(':');
    if (colonIdx === -1) continue;
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    const value = decl.slice(colonIdx + 1).trim();
    if (!prop || !value) continue;
    if (!SAFE_CSS_PROPERTIES.has(prop)) continue;
    const safeVal = sanitizeCssValue(value);
    if (safeVal) parts.push(`${prop}: ${safeVal}`);
  }
  return parts.join('; ');
}

export type ImageSourceTransform = (source: string) => string | null;

/** Path the authenticated image proxy serves from. */
export const PROTECTED_IMAGE_PATH = '/api/mail/resources/image/';

// One token segment pair, so a crafted path cannot walk out of the route.
const PROTECTED_IMAGE_SOURCE = /^\/api\/mail\/resources\/image\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const IMAGE_REFERENCE_ORIGIN = 'https://homemail.invalid';

const BLOCKED_IMAGE_PLACEHOLDER =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3Ctext%3E\u0418\u0437\u043e\u0431\u0440\u0430\u0436\u0435\u043d\u0438\u0435 \u0437\u0430\u0431\u043b\u043e\u043a\u0438\u0440\u043e\u0432\u0430\u043d\u043e%3C/text%3E%3C/svg%3E";

/**
 * Resolves an `<img src>` value against a fixed reference origin.
 *
 * Args:
 *   source: Raw attribute value.
 *
 * Returns:
 *   The resolved URL, or null when the value is not a URL at all.
 */
export function resolveImageSource(source: string): URL | null {
  try {
    return new URL(source, IMAGE_REFERENCE_ORIGIN);
  } catch {
    return null;
  }
}

/**
 * Tells whether an image source points outside HomeMail.
 *
 * Protocol-relative values count as external, relative ones do not, and a
 * value that cannot be parsed is treated as external.
 *
 * Args:
 *   source: Raw attribute value.
 *
 * Returns:
 *   True when the browser would load the image from another origin.
 */
export function isExternalImageSource(source: string): boolean {
  const parsed = resolveImageSource(source);
  if (!parsed) return true;
  if (!['http:', 'https:'].includes(parsed.protocol)) return false;
  return parsed.origin !== IMAGE_REFERENCE_ORIGIN;
}

/**
 * Picks the value an `<img src>` may keep when the transform left it alone.
 *
 * A relative path from the message itself is not an image the sender is
 * allowed to make the client request, so only inline data, cid references,
 * external images (allowed or blocked) and the already-proxied path survive.
 *
 * Args:
 *   source: Attribute value the transform passed through unchanged.
 *   allowRemoteImages: Keep an external source instead of the placeholder.
 *
 * Returns:
 *   The value to keep, or null when the attribute must be dropped.
 */
function allowedImageSource(source: string, allowRemoteImages: boolean): string | null {
  if (/^data:image\//i.test(source) || /^cid:/i.test(source)) return source;
  // The client sanitizes the delivered HTML a second time, without a
  // transform, and must keep what the server already proxied.
  if (PROTECTED_IMAGE_SOURCE.test(source)) return source;
  if (!isExternalImageSource(source)) return null;
  return allowRemoteImages ? source : BLOCKED_IMAGE_PLACEHOLDER;
}

/**
 * Sanitizes message HTML for display.
 *
 * Args:
 *   html: Message body HTML.
 *   allowRemoteImages: Keep http(s) image sources instead of a placeholder.
 *   transformImageSource: Optional rewrite of an `<img src>` value, e.g. to
 *     route cid: attachments through the authenticated image endpoint.
 *
 * Returns:
 *   The sanitized HTML.
 */
export function sanitizeHtml(
  html: string,
  allowRemoteImages: boolean = false,
  transformImageSource?: ImageSourceTransform
): string {
  const config: Parameters<typeof DOMPurify.sanitize>[1] = {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: FORBIDDEN_ATTR,
    ALLOW_DATA_ATTR: false,
    // Explicitly disable unknown protocols so cid:, data:, custom-scheme: etc.
    // cannot be used in href/src without our explicit allowlist below.
    ALLOW_UNKNOWN_PROTOCOLS: false,
    // Force all href/src values through our hook — DOMPurify strips what it
    // doesn't recognise when ALLOW_UNKNOWN_PROTOCOLS is false, but we also
    // whitelist explicitly at hook level for defence in depth.
    FORCE_BODY: true,
  };

  // Hook: sanitize inline style values to only allow safe CSS properties, and
  // force link targets through the DOM so a message cannot keep its own (or
  // dodge the rewrite with a value that merely looks like an attribute).
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.hasAttribute('style')) {
      const raw = node.getAttribute('style') || '';
      const safe = sanitizeInlineStyle(raw);
      if (safe) {
        node.setAttribute('style', safe);
      } else {
        node.removeAttribute('style');
      }
    }
    if (node.tagName === 'A') {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });

  // Image sources are decided on the DOM node, before DOMPurify serializes it:
  // matching the attributes of the final string would miss rewritten values and
  // protocol-relative sources.
  DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
    if (node.tagName !== 'IMG' || data.attrName !== 'src') return;

    const original = data.attrValue.trim();
    const transformed = transformImageSource ? transformImageSource(original) : original;

    if (transformed === null) {
      data.keepAttr = false;
      return;
    }

    if (transformed !== original) {
      // The transform is the only source of a proxied image URL.
      data.attrValue = transformed;
      return;
    }

    const allowed = allowedImageSource(original, allowRemoteImages);
    if (allowed === null) {
      data.keepAttr = false;
      return;
    }
    data.attrValue = allowed;
  });

  let sanitized = '';
  try {
    sanitized = DOMPurify.sanitize(html, config);
  } finally {
    // Hooks are global to DOMPurify; a leaked hook would run for other callers.
    DOMPurify.removeAllHooks();
  }

  sanitized = sanitized.replace(
    /<a\s+([^>]*href=["'])([^"']+)(["'][^>]*)>/gi,
    (match, before, url, after) => {
      const normalized = url.trim().toLowerCase();
      // Block dangerous protocols.  cid: is an email inline-image scheme;
      // it has no meaning in a browser context and gets replaced with #.
      if (
        normalized.startsWith('javascript:') ||
        normalized.startsWith('data:') ||
        normalized.startsWith('vbscript:') ||
        normalized.startsWith('cid:')
      ) {
        return match.replace(/href=["'][^"']+["']/, 'href="#"');
      }
      return match;
    }
  );

  sanitized = sanitized.replace(/<a(?![^>]*\shref=)([^>]*)>/gi, '<a href="#"$1>');

  return sanitized;
}
