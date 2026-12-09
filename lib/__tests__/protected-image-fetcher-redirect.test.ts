/**
 * Regression test for the redirect body leak reported in #160: a 3xx hop must
 * close the upstream response instead of draining an unbounded body.
 */

import { describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Socket } from 'node:net';
import { defaultRequestHop } from '@/lib/protected-image-fetcher';

describe('protected image hop', () => {
  it('closes a redirect response instead of draining its body', async () => {
    const sockets: Socket[] = [];
    const server = http.createServer((_request, response) => {
      // Declared body is never completed: draining it would hang forever.
      response.writeHead(302, {
        location: 'http://93.184.216.34/next',
        'content-length': String(4 * 1024 * 1024),
      });
      response.write(Buffer.alloc(1024));
    });
    server.on('connection', (socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const hop = await defaultRequestHop(
        new URL(`http://127.0.0.1:${port}/start`),
        '127.0.0.1',
        Date.now() + 4000,
      );
      expect(hop.status).toBe(302);
      expect(hop.headers.location).toBe('http://93.184.216.34/next');
      expect(hop.data).toHaveLength(0);
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});
