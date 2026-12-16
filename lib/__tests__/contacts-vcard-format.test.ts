/**
 * Standard vCard interchange.
 *
 * Cards exported by Google, Apple and Thunderbird carry parameters on their
 * property names and fold long lines, and the exporter has to produce a valid
 * structured N property.
 */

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
  withStorageLock: async (_keys: string | string[], fn: () => Promise<unknown>) => fn(),
}));

import { GET } from '@/app/api/contacts/export/route';
import { POST } from '@/app/api/contacts/import/route';
import type { Contact } from '@/lib/types';

function contact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 'contact-1',
    email: 'member@example.test',
    createdAt: new Date('2026-10-01T10:00:00Z'),
    updatedAt: new Date('2026-10-01T10:00:00Z'),
    groups: [],
    ...overrides,
  };
}

function importRequest(content: string) {
  return new NextRequest('https://app.example.test/api/contacts/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ format: 'vcard', content }),
  });
}

describe('vCard import of standard cards', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'owner@example.test' });
    mocks.readStorage.mockResolvedValue([]);
    mocks.writeStorage.mockResolvedValue(undefined);
  });

  it('reads parameterized EMAIL and TEL properties and unfolded lines', async () => {
    const content = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:John Appleseed',
      'N:Appleseed;John;;;',
      'EMAIL;TYPE=INTERNET;TYPE=pref:john@example.test',
      'TEL;TYPE=CELL:+7 999 123-45-67',
      'NOTE:first line ',
      ' second line',
      'END:VCARD',
      'BEGIN:VCARD',
      'VERSION:4.0',
      'FN:Jane Roe',
      'EMAIL;TYPE=work:jane@example.test',
      'TEL;TYPE=work,voice:tel:+1-555-0100',
      'END:VCARD',
    ].join('\r\n');

    const response = await POST(importRequest(content));

    expect(response.status).toBe(200);
    const stored = mocks.writeStorage.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>;
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({
      email: 'john@example.test',
      name: 'John Appleseed',
      phone: '+7 999 123-45-67',
      notes: 'first line second line',
    });
    expect(stored[1]).toMatchObject({
      email: 'jane@example.test',
      name: 'Jane Roe',
      phone: 'tel:+1-555-0100',
    });
  });

  it('reads a folded property value and grouped property names', async () => {
    const content = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Very Long',
      ' Name',
      'item1.EMAIL;TYPE=INTERNET:',
      ' folded@example.test',
      'END:VCARD',
    ].join('\n');

    const response = await POST(importRequest(content));

    expect(response.status).toBe(200);
    const stored = mocks.writeStorage.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>;
    expect(stored[0]).toMatchObject({
      email: 'folded@example.test',
      name: 'Very LongName',
    });
  });
});

describe('vCard export', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'owner@example.test' });
  });

  it('writes a valid empty N property when the contact has no name', async () => {
    mocks.readStorage.mockResolvedValue([
      contact({ email: 'noname@example.test', name: undefined }),
    ]);

    const response = await GET(
      new NextRequest('https://app.example.test/api/contacts/export?format=vcard')
    );
    const body = await response.text();

    expect(body.split('\r\n')).toContain('N:;;;;');
    const nLine = body.split('\r\n').find((line) => line.startsWith('N:'))!;
    expect(nLine).not.toContain('noname@example.test');
    expect(nLine.split(';')).toHaveLength(5);
  });

  it('writes family and given name parts into N in the standard order', async () => {
    mocks.readStorage.mockResolvedValue([
      contact({ email: 'john@example.test', name: 'John Doe' }),
    ]);

    const response = await GET(
      new NextRequest('https://app.example.test/api/contacts/export?format=vcard')
    );
    const body = await response.text();

    expect(body.split('\r\n')).toContain('N:Doe;John;;;');
  });
});
