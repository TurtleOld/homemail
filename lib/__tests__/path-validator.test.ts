/**
 * Regression tests for the path validator bypass reported in #160: a sibling
 * directory whose name starts with the base directory name.
 */

import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { validatePath } from '@/lib/path-validator';

const baseDir = path.join(tmpdir(), 'homemail-path-validator');

describe('validatePath', () => {
  it('accepts relative paths inside the base directory', () => {
    expect(validatePath('contacts.json', baseDir)).toMatchObject({
      valid: true,
      normalizedPath: path.join(baseDir, 'contacts.json'),
    });
    expect(validatePath('nested/mail.json', baseDir).valid).toBe(true);
  });

  it('rejects traversal sequences', () => {
    expect(validatePath('../../etc/passwd', baseDir).valid).toBe(false);
    expect(validatePath('..\\..\\windows\\system32', baseDir).valid).toBe(false);
  });

  it('rejects absolute paths, including a sibling that shares the base name', () => {
    expect(validatePath(path.join(baseDir, 'keys.json'), baseDir).valid).toBe(false);
    expect(validatePath(`${baseDir}-secret/keys.json`, baseDir).valid).toBe(false);
    expect(validatePath('/etc/shadow', baseDir).valid).toBe(false);
  });

  it('handles a root base directory without producing a doubled separator', () => {
    expect(validatePath('etc/hosts.txt', path.sep)).toMatchObject({
      valid: true,
      normalizedPath: path.join(path.sep, 'etc', 'hosts.txt'),
    });
  });
});
