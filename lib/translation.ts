/** Maximum characters accepted by the translation API in one request. */
export const MAX_TRANSLATE_TEXT_LENGTH = 5000;

/**
 * Converts message HTML into readable plain text for translation.
 *
 * Args:
 *   html: Message body HTML.
 *
 * Returns:
 *   Plain text without script/style content or markup.
 */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' ')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits text into chunks that fit the translation API limit.
 *
 * Args:
 *   text: Text to translate.
 *   limit: Maximum characters per chunk.
 *
 * Returns:
 *   Non-empty chunks, each no longer than the limit.
 */
export function splitTextForTranslation(
  text: string,
  limit: number = MAX_TRANSLATE_TEXT_LENGTH
): string[] {
  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length) {
      const slice = text.slice(start, end);
      const breakAt = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf(' '));
      if (breakAt > 0) {
        end = start + breakAt + 1;
      }
    }

    // Never split a surrogate pair, which would corrupt both halves.
    if (
      end < text.length &&
      end - start > 1 &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff &&
      text.charCodeAt(end) >= 0xdc00 &&
      text.charCodeAt(end) <= 0xdfff
    ) {
      end -= 1;
    }

    const chunk = text.slice(start, end).trim();
    if (chunk) {
      chunks.push(chunk);
    }
    start = end;
  }

  return chunks;
}
