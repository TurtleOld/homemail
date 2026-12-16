/**
 * Regression tests for the HTML sanitizer bypasses reported in #160:
 * CSS image-loading functions, the anchor `target`/`rel` query-string trick
 * and DOMPurify hook cleanup.
 */

import { describe, expect, it, vi } from 'vitest';
import DOMPurify from 'isomorphic-dompurify';
import { sanitizeHtml } from '@/lib/sanitize';

describe('sanitizeHtml CSS resource bypasses', () => {
  it('strips every CSS construct that can load a remote resource', () => {
    const values = [
      'image-set("https://tracker.example/px.png" 1x)',
      '-webkit-image-set("https://tracker.example/px.png" 1x)',
      'image("https://tracker.example/px.png")',
      'url(https://tracker.example/px.png)',
      'https://tracker.example/px.png',
      '//tracker.example/px.png',
    ];

    for (const value of values) {
      const result = sanitizeHtml(`<div style="background: ${value}">x</div>`);
      expect(result, value).not.toContain('tracker.example');
    }
  });

  it('keeps harmless declarations intact', () => {
    const result = sanitizeHtml('<div style="background: #ff0000; color: blue">x</div>');
    expect(result).toContain('background: #ff0000');
    expect(result).toContain('color: blue');
  });
});

describe('sanitizeHtml image sources', () => {
  it('blocks a protocol-relative image source as well as an absolute one', () => {
    expect(sanitizeHtml('<img src="//tracker.example/px.png">')).not.toContain('tracker.example');
    expect(sanitizeHtml('<img src="https://tracker.example/px.png">')).not.toContain(
      'tracker.example',
    );
  });

  it('keeps inline data images and cid references', () => {
    const dataImage = 'data:image/png;base64,iVBORw0KGgo=';

    expect(sanitizeHtml(`<img src="${dataImage}">`)).toContain(dataImage);
    expect(sanitizeHtml('<img src="cid:logo@example.com">')).toContain('cid:logo@example.com');
  });

  it('drops an arbitrary relative source the message supplied itself', () => {
    for (const source of ['/api/auth/logout', '/secret', '../secret']) {
      expect(sanitizeHtml(`<img src="${source}">`), source).not.toMatch(/<img[^>]*\ssrc=/);
    }
  });

  it('keeps the proxied resource path on a second, transform-less pass', () => {
    const proxied = '/api/mail/resources/image/eyJ2IjoxfQ.c2lnbmF0dXJl';

    expect(sanitizeHtml(`<img src="${proxied}">`, false)).toContain(proxied);
  });

  it('rejects a proxied-looking path that tries to walk out of the route', () => {
    for (const source of [
      '/api/mail/resources/image/../../auth/logout',
      '/api/mail/resources/image//secret',
      '/api/mail/resources/image/token/extra',
    ]) {
      expect(sanitizeHtml(`<img src="${source}">`), source).not.toMatch(/<img[^>]*\ssrc=/);
    }
  });

  it('applies the source transform before the remote check', () => {
    const result = sanitizeHtml('<img src="cid:logo@example.com">', false, (source) =>
      source.startsWith('cid:') ? '/api/mail/resources/image/token' : source,
    );

    expect(result).toContain('/api/mail/resources/image/token');
    expect(result).not.toContain('cid:');
  });

  it('removes a source the transform refuses to proxy', () => {
    const result = sanitizeHtml('<img src="https://tracker.example/px.png" alt="x">', false, () => null);

    expect(result).not.toContain('tracker.example');
    expect(result).not.toMatch(/<img[^>]*\ssrc=/);
  });
});

describe('sanitizeHtml class attribute', () => {
  it('removes class attributes so email classes cannot affect app styles', () => {
    const result = sanitizeHtml(
      '<div class="fixed inset-0 z-50 bg-black/50">Overlay</div>',
    );

    expect(result).not.toMatch(/\sclass=/i);
    expect(result).toContain('Overlay');
  });
});

describe('sanitizeHtml anchor hardening', () => {
  it('adds target/rel when the URL query string mimics the attributes', () => {
    const result = sanitizeHtml('<a href="https://example.com/?target=1&rel=1">x</a>');
    expect(result).toContain('target="_blank"');
    expect(result).toContain('rel="noopener noreferrer"');
  });

  it('overrides target and rel supplied by the message', () => {
    const result = sanitizeHtml(
      '<a href="https://example.com" target="_top" rel="opener">x</a>',
    );
    expect(result).toContain('target="_blank"');
    expect(result).toContain('rel="noopener noreferrer"');
    expect(result).not.toContain('_top');
    expect(result).not.toContain('"opener"');
  });

  it('removes its DOMPurify hooks even when sanitization throws', () => {
    const removeAllHooks = vi.spyOn(DOMPurify, 'removeAllHooks');
    vi.spyOn(DOMPurify, 'sanitize').mockImplementationOnce(() => {
      throw new Error('sanitize failed');
    });

    expect(() => sanitizeHtml('<p>x</p>')).toThrow('sanitize failed');
    expect(removeAllHooks).toHaveBeenCalled();

    vi.restoreAllMocks();
  });
});
