import { describe, expect, it } from 'vitest';
import { buildPrintDocument } from '@/lib/message-print';

describe('buildPrintDocument', () => {
  it('escapes message metadata before placing it in the print document', () => {
    const document = buildPrintDocument({
      subject: '</title><script>alert("subject")</script>',
      from: 'Mallory <mallory@example.test><img src=x onerror=alert(1)>',
      to: ['<svg onload=alert(2)>'],
      cc: ['"Quoted" <cc@example.test>'],
      date: '<b>today</b>',
      bodyHtml: '<p>Message body</p>',
    });

    expect(document).not.toContain('<script>');
    expect(document).not.toContain('<img');
    expect(document).not.toContain('<svg');
    expect(document).not.toContain('<b>today</b>');
    expect(document).toContain('&lt;script&gt;alert(&quot;subject&quot;)&lt;/script&gt;');
    expect(document).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(document).toContain('&lt;svg onload=alert(2)&gt;');
    expect(document).toContain('&lt;b&gt;today&lt;/b&gt;');
    expect(document).toContain('<p>Message body</p>');
  });

  it('renders subject, recipients and body in the print layout', () => {
    const document = buildPrintDocument({
      subject: 'Quarterly report',
      from: 'Alice <alice@example.test>',
      to: ['Bob <bob@example.test>'],
      cc: ['Carol <carol@example.test>'],
      date: '12 December 2026',
      bodyHtml: '<p>Hello</p>',
    });

    expect(document).toContain('<title>Quarterly report</title>');
    expect(document).toContain(
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src \'self\' data:; style-src \'unsafe-inline\'">'
    );
    expect(document).toContain('Alice &lt;alice@example.test&gt;');
    expect(document).toContain('Bob &lt;bob@example.test&gt;');
    expect(document).toContain('Carol &lt;carol@example.test&gt;');
    expect(document).toContain('12 December 2026');
    expect(document).toContain('<p>Hello</p>');
  });
});
