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
      '= /api/mail/messages/bulk/export',
      '/api/mail/resources/image/',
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

  it('hides the security headers Next.js already sets before adding its own', async () => {
    const config = await readProxyConfig();
    const proxying = locationBlocks(config).filter((block) => block.body.includes('proxy_pass'));

    for (const block of proxying) {
      for (const name of ['X-Frame-Options', 'X-Content-Type-Options', 'Referrer-Policy']) {
        expect(block.body).toContain(`proxy_hide_header ${name};`);
      }
    }
  });

  it('keeps SSE and streaming ZIP export timeouts longer than the app caps', async () => {
    const config = await readProxyConfig();
    const blocks = locationBlocks(config);
    const realtime = blocks.find((block) => block.name === '/api/mail/realtime');
    const exportBlock = blocks.find((block) => block.name === '= /api/mail/messages/bulk/export');

    const readTimeoutSeconds = (body: string): number => {
      const match = body.match(/proxy_read_timeout\s+(\d+)s;/);
      expect(match).not.toBeNull();
      return Number(match![1]);
    };

    expect(readTimeoutSeconds(realtime!.body)).toBeGreaterThan(30 * 60);
    expect(exportBlock!.body).toContain('proxy_buffering off;');
    expect(readTimeoutSeconds(exportBlock!.body)).toBeGreaterThan(60);
  });

  it('accepts request bodies up to 40M', async () => {
    const config = await readProxyConfig();

    expect(config).toMatch(/client_max_body_size\s+40M;/);
  });

  it('preserves image cache headers and a no-referrer policy on image resources', async () => {
    const config = await readProxyConfig();
    const image = locationBlocks(config).find(
      (block) => block.name === '/api/mail/resources/image/'
    );
    expect(image).toBeDefined();

    // The route sets Cache-Control (private, max-age=600) and Referrer-Policy
    // (no-referrer); nginx must pass the cache header through and replace only
    // the upstream referrer policy with the stricter value.
    expect(image!.body).not.toMatch(/proxy_hide_header\s+Cache-Control/);
    expect(image!.body).not.toMatch(/add_header\s+Cache-Control/);
    expect(image!.body).toContain('proxy_hide_header Referrer-Policy;');
    expect(image!.body).toMatch(/add_header\s+Referrer-Policy\s+'no-referrer'\s+always;/);
  });

  it('does not duplicate the SSE headers set by the realtime route', async () => {
    const config = await readProxyConfig();
    const realtime = locationBlocks(config).find((block) => block.name === '/api/mail/realtime');
    expect(realtime).toBeDefined();

    expect(realtime!.body).not.toMatch(/add_header\s+Cache-Control/);
    expect(realtime!.body).not.toMatch(/add_header\s+X-Accel-Buffering/);
    expect(realtime!.body).not.toMatch(/proxy_hide_header\s+Cache-Control/);
    expect(realtime!.body).not.toMatch(/proxy_hide_header\s+X-Accel-Buffering/);
  });

  it('keeps a single Service-Worker-Allowed header on the service worker', async () => {
    const config = await readProxyConfig();
    const serviceWorker = locationBlocks(config).find((block) => block.name === '= /sw.js');
    expect(serviceWorker).toBeDefined();

    expect(serviceWorker!.body).toContain('proxy_hide_header Service-Worker-Allowed;');
    const added = serviceWorker!.body.match(/add_header\s+Service-Worker-Allowed/g) ?? [];
    expect(added).toHaveLength(1);
  });

  it('maps the upgrade header to an empty Connection so upstream keepalive works', async () => {
    const config = await readProxyConfig();

    expect(config).toMatch(/map\s+\$http_upgrade\s+\$connection_upgrade\s*\{/);
    expect(config).toMatch(/default\s+upgrade;/);
    expect(config).toMatch(/''\s+'';/);
    expect(config).toContain('keepalive 64;');
    expect(config).not.toMatch(/proxy_set_header\s+Connection\s+'upgrade'/);
    expect(config).toMatch(/proxy_set_header\s+Connection\s+\$connection_upgrade;/);
  });

  it('uses HTTP/1.1 and forwards Host on the health probe', async () => {
    const config = await readProxyConfig();
    const health = locationBlocks(config).find((block) => block.name === '/api/health');
    expect(health).toBeDefined();

    expect(health!.body).toContain('proxy_http_version 1.1;');
    expect(headerValues(health!.body, 'Host')).toEqual(['$host']);
  });
});
