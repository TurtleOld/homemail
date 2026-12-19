import { describe, expect, it } from 'vitest';
import {
  isLabelKeyword,
  keywordPatchPath,
  labelKeywordFor,
  labelKeywordFromTagValue,
  slugifyLabelValue,
  uniqueLabelKeyword,
} from '@/lib/label-keywords';

describe('label keyword helpers', () => {
  it('builds a readable ASCII keyword from a label name', () => {
    expect(labelKeywordFor('Work', 'label_1')).toBe('$label_work');
    expect(labelKeywordFor('Family & Friends', 'label_2')).toBe('$label_family_friends');
    expect(labelKeywordFor('Работа', 'label_3')).toBe('$label_rabota');
  });

  it('falls back to the label id when the name has no ASCII form', () => {
    expect(labelKeywordFor('!!!', 'label_abc')).toBe('$label_abc');
  });

  it('derives a unique keyword when two labels share a name', () => {
    const taken = new Set<string>();
    expect(uniqueLabelKeyword('$label_work', taken)).toBe('$label_work');
    expect(uniqueLabelKeyword('$label_work', taken)).toBe('$label_work_2');
    expect(uniqueLabelKeyword('$label_work', taken)).toBe('$label_work_3');
  });

  it('reserves room for the suffix when a maximum-length keyword collides', () => {
    const longKeyword = `$label_${'a'.repeat(248)}`;
    const taken = new Set([longKeyword.toLowerCase()]);

    const first = uniqueLabelKeyword(longKeyword, taken);
    const second = uniqueLabelKeyword(longKeyword, taken);

    expect(first).toBe(`${longKeyword.slice(0, 253)}_2`);
    expect(second).toBe(`${longKeyword.slice(0, 253)}_3`);
    expect(first.length).toBeLessThanOrEqual(255);
    expect(second.length).toBeLessThanOrEqual(255);
  });

  it('fits an oversized keyword before checking whether it is taken', () => {
    const oversized = `$label_${'a'.repeat(300)}`;
    const fitted = oversized.slice(0, 255);

    const fresh = uniqueLabelKeyword(oversized, new Set());
    const collision = uniqueLabelKeyword(oversized, new Set([fitted]));

    expect(fresh).toBe(fitted);
    expect(collision).toBe(`${fitted.slice(0, 253)}_2`);
    expect(collision.length).toBeLessThanOrEqual(255);
  });

  it('recognizes only prefixed label keywords', () => {
    expect(isLabelKeyword('$label_work')).toBe(true);
    expect(isLabelKeyword('$seen')).toBe(false);
    expect(isLabelKeyword('$label_')).toBe(false);
    expect(isLabelKeyword('$label_bad/keyword')).toBe(false);
  });

  it('rejects keywords longer than the protocol limit', () => {
    expect(isLabelKeyword(`$label_${'a'.repeat(248)}`)).toBe(true);
    expect(isLabelKeyword(`$label_${'a'.repeat(249)}`)).toBe(false);
  });

  it('turns a tag value into the matching keyword', () => {
    expect(labelKeywordFromTagValue('Work')).toBe('$label_work');
    expect(labelKeywordFromTagValue('$label_existing')).toBe('$label_existing');
    expect(labelKeywordFromTagValue('Работа')).toBe('$label_rabota');
    expect(slugifyLabelValue('  hello world  ')).toBe('hello_world');
  });

  it('escapes JSON pointer characters in a patch path', () => {
    expect(keywordPatchPath('$label_work')).toBe('keywords/$label_work');
    expect(keywordPatchPath('$label_a/b~c')).toBe('keywords/$label_a~1b~0c');
  });
});
