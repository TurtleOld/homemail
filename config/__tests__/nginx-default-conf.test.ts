import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** Ranges whose connections nginx may accept a forwarded client address from. */
const TRUSTED_RANGES = [
  '127.0.0.1/32',
  '::1/128',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
];

interface LocationBlock {
  name: string;
  body: string;
}

async function readProxyConfig(): Promise<string> {
  return fs.readFile(path.join(process.cwd(), 'config/nginx/default.conf'), 'utf-8');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Every value of a `proxy_set_header <name> ...;` directive in a config fragment. */
function headerValues(config: string, name: string): string[] {
  const pattern = new RegExp(`proxy_set_header\\s+${name}\\s+([^;]+);`, 'g');
  return [...config.matchAll(pattern)].map((match) => match[1].trim());
}

/**
 * Split a config into its `location` blocks.
 *
 * Blocks are found by brace depth rather than by the closing indentation, so a
 * nested block would not end its parent early.
 */
function locationBlocks(config: string): LocationBlock[] {
  const lines = config.split('\n');
  const blocks: LocationBlock[] = [];
  let depth = 0;
  let open: { name: string; start: number; depth: number } | null = null;

  lines.forEach((line, index) => {
    if (!open) {
      const match = line.match(/^\s*location\s+(.+?)\s*\{\s*$/);
      if (match) {
        open = { name: match[1].trim(), start: index, depth };
      }
    }

    for (const char of line) {
      if (char === '{') depth++;
      else if (char === '}') depth--;
    }

    if (open && depth === open.depth) {
      blocks.push({ name: open.name, body: lines.slice(open.start, index + 1).join('\n') });
      open = null;
    }
  });

  return blocks;
}

describe('nginx reverse proxy config', () => {
  it('recovers the client address from X-Forwarded-For on trusted hops', async () => {
    const config = await readProxyConfig();

    for (const range of TRUSTED_RANGES) {
      expect(config).toMatch(new RegExp(`set_real_ip_from\\s+${escapeRegExp(range)};`));
    }
    expect(config).toMatch(/real_ip_header\s+X-Forwarded-For;/);
    expect(config).toMatch(/real_ip_recursive\s+on;/);
  });

  it('keys the trusted-proxy check on the TCP peer, not the rewritten address', async () => {
    const config = await readProxyConfig();

    // $remote_addr holds the client address after realip rewrites it, so trusting
    // it would let a client that claims a private address choose its own scheme.
    expect(config).toMatch(/geo\s+\$realip_remote_addr\s+\$trusted_proxy\s*\{/);
    expect(config).not.toMatch(/geo\s+\$remote_addr\s+\$trusted_proxy\s*\{/);
  });

  it('forwards the client address from every proxying location', async () => {
    const config = await readProxyConfig();
    const proxying = locationBlocks(config).filter((block) => block.body.includes('proxy_pass'));

    expect(proxying.map((block) => block.name)).toEqual([
      '/api/auth/oauth/authorize',
      '= /api/auth/oauth/callback',
      '/api/mail/realtime',
      '= /sw.js',
      '/_next/static/',
      '/',
      '/api/health',
    ]);

    for (const block of proxying) {
      expect(headerValues(block.body, 'X-Real-IP')).toEqual(['$remote_addr']);
      expect(headerValues(block.body, 'X-Forwarded-For')).toEqual(['$remote_addr']);
    }
    expect(config).not.toContain('$proxy_add_x_forwarded_for');
  });
});
