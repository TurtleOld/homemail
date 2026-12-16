import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  readStorage: vi.fn(),
  writeStorage: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/storage', () => ({
  readStorage: mocks.readStorage,
  writeStorage: mocks.writeStorage,
}));

import { GET, POST } from '@/app/api/settings/hotkeys/route';

/**
 * Builds a hotkey request.
 *
 * Args:
 *   body: Request body to send as JSON.
 *
 * Returns:
 *   The request the settings editor sends.
 */
function post(body: unknown) {
  return new NextRequest('https://app.example.test/api/settings/hotkeys', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const HOTKEY = { id: 'compose', action: 'compose', keys: 'ctrl+k', enabled: true };

describe('/api/settings/hotkeys validation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.readStorage.mockResolvedValue([]);
    mocks.writeStorage.mockResolvedValue(undefined);
  });

  it('rejects a hotkey that is not an object list', async () => {
    const response = await POST(post({ hotkeys: 'ctrl+k' }));

    expect(response.status).toBe(400);
    expect(mocks.writeStorage).not.toHaveBeenCalled();
  });

  it('rejects a hotkey with missing fields', async () => {
    const response = await POST(post({ hotkeys: [{ id: 'compose', keys: 'ctrl+k' }] }));

    expect(response.status).toBe(400);
    expect(mocks.writeStorage).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ error: 'Invalid input' });
  });

  it('rejects a malformed JSON body as a client error', async () => {
    const response = await POST(
      new NextRequest('https://app.example.test/api/settings/hotkeys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      })
    );

    expect(response.status).toBe(400);
    expect(mocks.writeStorage).not.toHaveBeenCalled();
  });

  it('accepts a cleared key binding the editor can save', async () => {
    const response = await POST(post({ hotkeys: [{ ...HOTKEY, keys: '' }] }));

    expect(response.status).toBe(200);
    expect(mocks.writeStorage).toHaveBeenCalledWith('hotkeys:account-1', [{ ...HOTKEY, keys: '' }]);
  });

  it('stores a valid hotkey list', async () => {
    const response = await POST(post({ hotkeys: [HOTKEY] }));

    expect(response.status).toBe(200);
    expect(mocks.writeStorage).toHaveBeenCalledWith('hotkeys:account-1', [HOTKEY]);
  });

  it('reads stored hotkeys back', async () => {
    mocks.readStorage.mockResolvedValue([HOTKEY]);

    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([HOTKEY]);
    expect(mocks.readStorage).toHaveBeenCalledWith('hotkeys:account-1', []);
  });

  it('drops an unreadable row from stored data instead of blocking the editor', async () => {
    const legacy = { id: 'reply', keys: 'r' };
    mocks.readStorage.mockResolvedValue([legacy, HOTKEY]);

    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([HOTKEY]);
  });

  it('returns an empty list for a legacy payload that is not a list', async () => {
    mocks.readStorage.mockResolvedValue('ctrl+k');

    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([]);
  });

  it('rejects a request without a session', async () => {
    mocks.getSession.mockResolvedValue(null);

    const response = await POST(post({ hotkeys: [HOTKEY] }));

    expect(response.status).toBe(401);
    expect(mocks.writeStorage).not.toHaveBeenCalled();
  });
});

describe('/api/settings/hotkeys configured header', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.writeStorage.mockResolvedValue(undefined);
  });

  it('marks a missing slot as not configured', async () => {
    mocks.readStorage.mockImplementation((_key: string, defaultValue: unknown) =>
      Promise.resolve(defaultValue)
    );

    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([]);
    expect(response.headers.get('x-hotkeys-configured')).toBe('false');
  });

  it('marks a saved empty list as configured so defaults do not come back', async () => {
    mocks.readStorage.mockResolvedValue([]);

    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([]);
    expect(response.headers.get('x-hotkeys-configured')).toBe('true');
  });
});
