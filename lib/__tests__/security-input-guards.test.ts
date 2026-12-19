/**
 * Security input guard regression tests.
 *
 * Covers:
 *  - storage key path-traversal guard
 *  - DOMPurify hardening (style, unknown protocols, cid:)
 *  - attachment filename sanitization and MIME whitelist
 *  - open-redirect guard (isSafeRedirectPath)
 */

import { describe, it, expect, vi, beforeAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { isSafeRedirectPath } from '../safe-redirect';
import { safeMime, sanitizeFilename } from '../attachment-headers';

// ─────────────────────────────────────────────────────────────────────────────
// Storage key path traversal
// ─────────────────────────────────────────────────────────────────────────────
describe('storageKeyToPath', () => {
  // We test the guard by calling readStorage/writeStorage with bad keys.
  // Because they are async and touch the FS, we mock fs.readFile/writeFile
  // and only care that the validation layer throws before reaching them.

  it('rejects path traversal attempts', async () => {
    const DATA_DIR = path.join(os.tmpdir(), `test-storage-${Date.now()}`);
    // Override DATA_DIR via env before importing so the module uses our tmp dir.
    process.env.DATA_DIR = DATA_DIR;

    // Re-import to pick up the env override (Vitest isolates modules per test by default
    // only when using `vi.resetModules`).
    vi.resetModules();
    const { readStorage } = await import('../storage');

    await expect(readStorage('../../../etc/passwd', null)).rejects.toThrow();
    await expect(readStorage('..\\..\\windows\\system32', null)).rejects.toThrow();
    await expect(readStorage('/etc/shadow', null)).rejects.toThrow();
  });

  it('rejects keys with invalid characters', async () => {
    vi.resetModules();
    const { readStorage } = await import('../storage');

    // Null byte
    await expect(readStorage('key\x00evil', null)).rejects.toThrow();
    // Spaces
    await expect(readStorage('key with spaces', null)).rejects.toThrow();
    // Too long
    await expect(readStorage('a'.repeat(257), null)).rejects.toThrow();
  });

  it('accepts valid keys', async () => {
    const DATA_DIR = path.join(os.tmpdir(), `test-storage-valid-${Date.now()}`);
    process.env.DATA_DIR = DATA_DIR;
    vi.resetModules();
    const { readStorage } = await import('../storage');

    // Should resolve (file won't exist → returns defaultValue, no throw)
    await expect(readStorage('contacts:user123', [])).resolves.toEqual([]);
    await expect(readStorage('settings:abc-def_ghi', null)).resolves.toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// DOMPurify hardening
// ─────────────────────────────────────────────────────────────────────────────
describe('sanitizeHtml', () => {
  // Import after potential module resets
  let sanitizeHtml: (html: string, allowRemoteImages?: boolean) => string;

  beforeAll(async () => {
    vi.resetModules();
    const mod = await import('../sanitize');
    sanitizeHtml = mod.sanitizeHtml;
  });

  it('strips inline CSS with tracking pixel via background-image', () => {
    const html = '<div style="background-image:url(https://tracker.example.com/pixel.png)">x</div>';
    const result = sanitizeHtml(html);
    expect(result).not.toContain('background-image');
    expect(result).not.toContain('tracker.example.com');
  });

  it('blocks cid: links', () => {
    const result = sanitizeHtml('<a href="cid:image001@example.com">inline</a>');
    expect(result).not.toContain('cid:');
    expect(result).toContain('href="#"');
  });

  it('blocks unknown-protocol links', () => {
    const result = sanitizeHtml('<a href="x-my-scheme://something">link</a>');
    // DOMPurify with ALLOW_UNKNOWN_PROTOCOLS:false should strip the href.
    expect(result).not.toContain('x-my-scheme:');
  });

  it('blocks javascript: href', () => {
    const result = sanitizeHtml('<a href="javascript:alert(1)">xss</a>');
    expect(result).not.toContain('javascript:');
  });

  it('blocks data: href', () => {
    const result = sanitizeHtml('<a href="data:text/html,<script>alert(1)</script>">xss</a>');
    expect(result).not.toContain('data:text/html');
  });

  it('strips all on* event handlers', () => {
    const handlers = [
      'onerror',
      'onload',
      'onclick',
      'onmouseover',
      'onfocus',
      'onblur',
      'oninput',
    ];
    for (const h of handlers) {
      const result = sanitizeHtml(`<img ${h}="alert(1)" src="a.jpg">`);
      expect(result, `${h} should be stripped`).not.toContain(h);
    }
  });

  it('strips <script> tags', () => {
    const result = sanitizeHtml('<script>alert(1)</script><p>safe</p>');
    expect(result).not.toContain('<script>');
    expect(result).toContain('<p>safe</p>');
  });

  it('strips <base> tag', () => {
    const result = sanitizeHtml('<base href="https://evil.com">');
    expect(result).not.toContain('<base');
  });

  it('strips <link> tag', () => {
    const result = sanitizeHtml('<link rel="stylesheet" href="https://evil.com/evil.css">');
    expect(result).not.toContain('<link');
  });

  it('blocks remote images by default', () => {
    const result = sanitizeHtml('<img src="https://tracker.example.com/open.gif" alt="t">', false);
    expect(result).not.toContain('tracker.example.com');
  });

  it('allows remote images when opt-in', () => {
    const result = sanitizeHtml('<img src="https://example.com/img.png" alt="x">', true);
    expect(result).toContain('example.com');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Attachment filename sanitization and MIME whitelist
// ─────────────────────────────────────────────────────────────────────────────

describe('sanitizeFilename', () => {
  it('strips CR/LF (header injection)', () => {
    const result = sanitizeFilename('evil\r\nX-Custom: injected');
    expect(result).not.toContain('\r');
    expect(result).not.toContain('\n');
  });

  it('strips null bytes', () => {
    const result = sanitizeFilename('file\x00.txt');
    expect(result).toBe('file.txt');
    expect(result).not.toContain('\x00');
  });

  it('strips double-quotes', () => {
    const result = sanitizeFilename('file"name.txt');
    expect(result).toBe('filename.txt');
  });

  it('strips leading dots from dotfiles', () => {
    // Leading-dot stripping prevents hidden-file names like ".bash_history"
    const result = sanitizeFilename('...dotfile');
    expect(result).toBe('dotfile');
  });

  it('does not contain CR/LF even in path-like names', () => {
    // Traversal paths used in Content-Disposition are still safe because
    // the OS never opens this string as a path — only sanitization of header
    // injection characters (CR/LF) is required here.
    const result = sanitizeFilename('../../../etc/passwd\r\nX-Injected: evil');
    expect(result).not.toContain('\r');
    expect(result).not.toContain('\n');
  });

  it('caps long filenames at 150 UTF-8 bytes', () => {
    const result = sanitizeFilename('a'.repeat(300));
    expect(Buffer.byteLength(result, 'utf-8')).toBeLessThanOrEqual(150);
    expect(result).toBe('a'.repeat(150));
  });

  it('caps multi-byte names without splitting a character', () => {
    const result = sanitizeFilename(`${'отчёт'.repeat(80)}📄.pdf`);
    expect(Buffer.byteLength(result, 'utf-8')).toBeLessThanOrEqual(150);
    // Buffer round-trip fails if a surrogate pair or UTF-8 sequence was cut.
    expect(Buffer.from(result, 'utf-8').toString('utf-8')).toBe(result);
  });

  it('returns "attachment" for empty/whitespace names', () => {
    expect(sanitizeFilename('')).toBe('attachment');
    expect(sanitizeFilename('   ')).toBe('attachment');
    expect(sanitizeFilename('...')).toBe('attachment');
  });
});

describe('safeMime', () => {
  it('converts text/html to octet-stream', () => {
    expect(safeMime('text/html')).toBe('application/octet-stream');
    expect(safeMime('text/html; charset=utf-8')).toBe('application/octet-stream');
  });

  it('converts text/xml to octet-stream', () => {
    expect(safeMime('text/xml')).toBe('application/octet-stream');
  });

  it('converts application/xhtml+xml to octet-stream', () => {
    expect(safeMime('application/xhtml+xml')).toBe('application/octet-stream');
  });

  it('keeps whitelisted application/xml while denying text/xml', () => {
    expect(safeMime('application/xml')).toBe('application/xml');
  });

  it('passes safe MIME types through', () => {
    expect(safeMime('image/png')).toBe('image/png');
    expect(safeMime('application/pdf')).toBe('application/pdf');
    expect(safeMime('text/plain')).toBe('text/plain');
  });

  it('maps unknown types to octet-stream', () => {
    expect(safeMime('application/x-strange-type')).toBe('application/octet-stream');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Open-redirect guard
// ─────────────────────────────────────────────────────────────────────────────

describe('isSafeRedirectPath', () => {
  it('allows safe relative paths', () => {
    expect(isSafeRedirectPath('/ru/mail')).toBe(true);
    expect(isSafeRedirectPath('/en/settings')).toBe(true);
    expect(isSafeRedirectPath('/')).toBe(true);
  });

  it('rejects absolute URLs', () => {
    expect(isSafeRedirectPath('https://evil.com')).toBe(false);
    expect(isSafeRedirectPath('http://evil.com/path')).toBe(false);
  });

  it('rejects protocol-relative URLs', () => {
    expect(isSafeRedirectPath('//evil.com')).toBe(false);
    expect(isSafeRedirectPath('//evil.com/page')).toBe(false);
  });

  it('rejects javascript: scheme', () => {
    expect(isSafeRedirectPath('javascript:alert(1)')).toBe(false);
  });

  it('rejects data: scheme', () => {
    expect(isSafeRedirectPath('data:text/html,x')).toBe(false);
  });

  it('rejects empty string', () => {
    expect(isSafeRedirectPath('')).toBe(false);
  });

  it('rejects a backslash path a URL parser would turn into //host', () => {
    expect(isSafeRedirectPath('/\\evil.com')).toBe(false);
    expect(isSafeRedirectPath('/\\evil.test/mail')).toBe(false);
  });

  it('rejects control characters a URL parser would strip into //host', () => {
    expect(isSafeRedirectPath('/\t/evil.test')).toBe(false);
    expect(isSafeRedirectPath('/\n/evil.test')).toBe(false);
    expect(isSafeRedirectPath('/ru/mail\u0000')).toBe(false);
    expect(isSafeRedirectPath('/ru/mail\u007f')).toBe(false);
  });
});
