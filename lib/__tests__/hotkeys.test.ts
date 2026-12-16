import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activeHotkeyKeys,
  DEFAULT_HOTKEYS,
  fetchHotkeys,
  normalizeHotkeyKeys,
} from '@/lib/hotkeys';

function response(body: unknown, header?: string) {
  return {
    ok: true,
    headers: { get: (name: string) => (name.toLowerCase() === 'x-hotkeys-configured' ? header ?? null : null) },
    json: async () => body,
  } as unknown as Response;
}

describe('hotkeys', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to defaults when the server has no stored list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response([], 'false')));

    await expect(fetchHotkeys()).resolves.toEqual(DEFAULT_HOTKEYS);
  });

  it('keeps an intentionally cleared list empty', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response([], 'true')));

    await expect(fetchHotkeys()).resolves.toEqual([]);
  });

  it('returns saved bindings', async () => {
    const saved = [{ id: 'compose', action: 'compose', keys: 'c', enabled: true }];
    vi.stubGlobal('fetch', vi.fn(async () => response(saved, 'true')));

    await expect(fetchHotkeys()).resolves.toEqual(saved);
  });

  it('does not return defaults when the hotkeys endpoint fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 }) as Response));

    await expect(fetchHotkeys()).resolves.toEqual([]);
  });

  it('normalizes cmd to meta so saved Command bindings stay active', () => {
    expect(normalizeHotkeyKeys('cmd+k, ctrl+k')).toBe('meta+k,ctrl+k');
    expect(normalizeHotkeyKeys('Cmd+Shift+K')).toBe('meta+Shift+K');
    expect(
      activeHotkeyKeys(
        [{ id: 'compose', action: 'compose', keys: 'cmd+k', enabled: true }],
        'compose'
      )
    ).toBe('meta+k');
  });

  it('treats disabled, cleared and missing bindings as inactive', () => {
    const bindings = [
      { id: 'compose' as const, action: 'compose', keys: ' c ', enabled: true },
      { id: 'reply' as const, action: 'reply', keys: 'r', enabled: false },
      { id: 'forward' as const, action: 'forward', keys: '   ', enabled: true },
    ];

    expect(activeHotkeyKeys(bindings, 'compose')).toBe('c');
    expect(activeHotkeyKeys(bindings, 'reply')).toBeNull();
    expect(activeHotkeyKeys(bindings, 'forward')).toBeNull();
    expect(activeHotkeyKeys(bindings, 'delete')).toBeNull();
  });
});
