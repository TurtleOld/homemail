// @vitest-environment node
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: Record<string, unknown>) => void;

interface CacheStub {
  put: ReturnType<typeof vi.fn>;
}

/** Load public/sw.js into a minimal Service Worker sandbox. */
async function loadServiceWorker() {
  const source = await fs.readFile(path.join(process.cwd(), 'public/sw.js'), 'utf-8');
  const listeners = new Map<string, Listener>();
  const cacheStub: CacheStub = { put: vi.fn().mockResolvedValue(undefined) };

  const caches = {
    keys: vi.fn().mockResolvedValue(['mail-client-v2']),
    delete: vi.fn().mockResolvedValue(true),
    open: vi.fn().mockResolvedValue(cacheStub),
    match: vi.fn().mockResolvedValue(undefined),
  };

  const fetchedResponse = {
    status: 200,
    type: 'basic',
    clone: () => fetchedResponse,
  };

  const fetch = vi.fn().mockResolvedValue(fetchedResponse);

  const self = {
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, listener);
    },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(), openWindow: vi.fn() },
  };

  vm.runInNewContext(source, {
    self,
    caches,
    fetch,
    URL,
    Promise,
    console,
  });

  return { listeners, caches, cacheStub, fetch };
}

function requestFor(url: string, options: { method?: string; destination?: string } = {}) {
  return {
    url,
    method: options.method ?? 'GET',
    destination: options.destination ?? 'document',
  };
}

async function dispatchFetch(listener: Listener | undefined, request: Record<string, unknown>) {
  let responsePromise: Promise<unknown> | undefined;
  listener?.({
    request,
    respondWith: (promise: Promise<unknown>) => {
      responsePromise = promise;
    },
  });
  if (responsePromise) await responsePromise;
  // Let the fire-and-forget cache.put chain run before asserting on it.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Service Worker cache policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['/ru/mail', '/en/settings', '/ru/contacts', '/en/contacts/import'])(
    'does not cache authorized section navigation to %s',
    async (pathname) => {
      const { listeners, cacheStub } = await loadServiceWorker();

      await dispatchFetch(
        listeners.get('fetch'),
        requestFor(`https://mail.example.test${pathname}`)
      );

      expect(cacheStub.put).not.toHaveBeenCalled();
    }
  );

  it('does not register a web push handler', async () => {
    const { listeners } = await loadServiceWorker();

    expect(listeners.has('push')).toBe(false);
  });

  it('still caches static assets for offline fallback', async () => {
    const { listeners, cacheStub } = await loadServiceWorker();

    await dispatchFetch(
      listeners.get('fetch'),
      requestFor('https://mail.example.test/icons/mail-icon.png', { destination: 'image' })
    );

    expect(cacheStub.put).toHaveBeenCalled();
  });
});
