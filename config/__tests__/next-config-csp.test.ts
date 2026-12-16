// @vitest-environment node
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const CONFIG_PATH = path.join(process.cwd(), 'next.config.js');

interface HeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

/** Load a fresh production config so the NODE_ENV-dependent headers are evaluated. */
async function productionHeaders(): Promise<HeaderRule[]> {
  delete require.cache[CONFIG_PATH];
  const config = require(CONFIG_PATH) as { headers: () => Promise<HeaderRule[]> };
  return config.headers();
}

function contentSecurityPolicy(headerValue: string, key: string): string {
  const rules = headerValue
    .split(';')
    .map((directive) => directive.trim())
    .filter(Boolean);
  const directive = rules.find((rule) => rule.startsWith(`${key} `));
  if (!directive) throw new Error(`CSP directive ${key} is missing`);
  return directive;
}

describe('production CSP', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows blob: PDF previews in frame-src and keeps external images off img-src', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    const rules = await productionHeaders();
    const headers = rules.find((rule) => rule.source === '/:path*')?.headers ?? [];

    for (const key of ['Content-Security-Policy', 'Content-Security-Policy-Report-Only']) {
      const csp = headers.find((header) => header.key === key)?.value ?? '';

      expect(contentSecurityPolicy(csp, 'frame-src')).toBe("frame-src 'self' blob:");
      expect(contentSecurityPolicy(csp, 'img-src')).toBe("img-src 'self' data: blob:");
      expect(csp).not.toMatch(/img-src[^;]*\bhttps:/);
    }
  });
});
