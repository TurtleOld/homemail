import { describe, expect, it } from 'vitest';
import {
  extractTemplateVariables,
  substituteTemplateVariables,
  templateBodyToHtml,
} from '@/lib/email-templates';

describe('email template helpers', () => {
  it('derives variables from subject and body without duplicates', () => {
    expect(
      extractTemplateVariables({
        subject: 'Hello {{name}}',
        body: 'Dear {{name}}, order {{order}}',
      })
    ).toEqual(['name', 'order']);
  });

  it('substitutes provided values and leaves unknown placeholders intact', () => {
    const result = substituteTemplateVariables('Hello {{name}}, {{missing}}', { name: 'Anna' });

    expect(result).toBe('Hello Anna, {{missing}}');
  });

  it('treats a blank value as not filled yet', () => {
    expect(substituteTemplateVariables('Hello {{name}}', { name: '  ' })).toBe('Hello {{name}}');
  });

  it('ignores inherited prototype properties when looking up a variable', () => {
    const inherited = Object.create({ constructor: 'should-not-replace' }) as Record<string, string>;

    expect(substituteTemplateVariables('Value {{constructor}}', {})).toBe('Value {{constructor}}');
    expect(substituteTemplateVariables('Value {{constructor}}', inherited)).toBe(
      'Value {{constructor}}'
    );
    expect(substituteTemplateVariables('Value {{toString}}', {})).toBe('Value {{toString}}');
  });

  it('escapes body text before turning newlines into line breaks', () => {
    expect(templateBodyToHtml('<b>Hi</b>\nthere')).toBe('<p>&lt;b&gt;Hi&lt;/b&gt;<br>there</p>');
  });
});
