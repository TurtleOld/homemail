import { describe, expect, it } from 'vitest';
import { htmlToPlainText, splitTextForTranslation } from '@/lib/translation';

describe('htmlToPlainText', () => {
  it('keeps separators between adjacent table cells and rows', () => {
    const text = htmlToPlainText(
      '<table><tr><td>Order</td><td>Total</td></tr><tr><td>1</td><td>100</td></tr></table>',
    );

    expect(text).toBe('Order Total\n1 100');
  });
});

describe('splitTextForTranslation', () => {
  it('never cuts through a surrogate pair at the chunk boundary', () => {
    const emoji = '😀';
    const text = `${'a'.repeat(4999)}${emoji}${'b'.repeat(100)}`;

    const chunks = splitTextForTranslation(text);

    expect(chunks.every((chunk) => chunk.length <= 5000)).toBe(true);
    expect(chunks.join('')).toBe(text);
    expect(chunks.some((chunk) => chunk.includes(emoji))).toBe(true);
    for (const chunk of chunks) {
      expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
});
