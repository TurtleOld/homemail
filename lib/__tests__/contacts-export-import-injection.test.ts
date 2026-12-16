/**
 * Regression tests for the CSV formula and vCard newline injections reported
 * in #160, plus the import validation limits.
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
import { isHomemailCsvRow } from '@/lib/contacts-csv';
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

function exportRequest(format: string): NextRequest {
  return new NextRequest(`https://app.example.test/api/contacts/export?format=${format}`);
}

function importRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest('https://app.example.test/api/contacts/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('contacts export', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'owner@example.test' });
  });

  it('neutralizes spreadsheet formulas in every CSV field', async () => {
    mocks.readStorage.mockResolvedValue([contact({
      email: 'member@example.test',
      name: '=HYPERLINK("http://evil.test")',
      phone: '+1 555 0100',
      notes: '@SUM(1+1)',
    })]);

    const body = await (await GET(exportRequest('csv'))).text();

    expect(body).toContain('"\'=HYPERLINK(""http://evil.test"")"');
    expect(body).toContain('"\'+1 555 0100"');
    expect(body).toContain('"\'@SUM(1+1)"');
    expect(body).not.toContain('"=HYPERLINK');
  });

  it('cannot break out of a vCard line with CRLF', async () => {
    mocks.readStorage.mockResolvedValue([contact({
      name: 'Ann\r\nBCC:attacker@example.test',
      notes: 'note\r\nEMAIL:attacker@example.test',
    })]);

    const body = await (await GET(exportRequest('vcard'))).text();

    expect(body).not.toMatch(/\r\nEMAIL:attacker@example\.test/);
    expect(body.split('\r\n').filter((line) => line.startsWith('EMAIL:'))).toHaveLength(1);
  });
});

describe('contacts import', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'owner@example.test' });
    mocks.readStorage.mockResolvedValue([]);
    mocks.writeStorage.mockResolvedValue(undefined);
  });

  it('rejects oversized payloads', async () => {
    const response = await POST(importRequest({
      format: 'csv',
      content: 'Email\n' + 'a'.repeat(3 * 1024 * 1024),
    }));

    expect(response.status).toBe(400);
    expect(mocks.writeStorage).not.toHaveBeenCalled();
  });

  it('skips contacts that fail schema validation', async () => {
    const response = await POST(importRequest({
      format: 'csv',
      content: 'Email,Name\nvalid@example.test,Valid\nnot-an-email,Invalid\n',
    }));

    expect(response.status).toBe(200);
    const stored = mocks.writeStorage.mock.calls[0][1] as Array<{ email: string }>;
    expect(stored.map((entry) => entry.email)).toEqual(['valid@example.test']);
    expect(await response.json()).toMatchObject({ imported: 1, rejected: 1 });
  });

  it('round-trips a CSV export through the importer', async () => {
    const original = contact({
      name: 'Doe, John',
      phone: '+7 999 123-45-67',
      notes: 'path \\ to file',
    });
    mocks.readStorage.mockResolvedValue([original]);

    const csv = await (await GET(exportRequest('csv'))).text();
    const [header, firstRow] = csv.split('\r\n');
    expect(header).toBe('Email,Name,Phone,Notes,HomeMailFormat');
    expect(firstRow.endsWith('"v1"')).toBe(true);
    expect(isHomemailCsvRow({ HomeMailFormat: 'v1' })).toBe(true);
    mocks.readStorage.mockResolvedValue([]);

    const response = await POST(importRequest({ format: 'csv', content: csv }));
    expect(response.status).toBe(200);

    const stored = mocks.writeStorage.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>;
    expect(stored[0]).toMatchObject({
      email: original.email,
      name: original.name,
      phone: original.phone,
      notes: original.notes,
    });
  });

  it('round-trips a vCard export through the importer', async () => {
    const original = contact({
      name: 'Doe, John',
      phone: '+7 999 123-45-67',
      notes: 'path \\ to file\nsecond line',
    });
    mocks.readStorage.mockResolvedValue([original]);

    const vcard = await (await GET(exportRequest('vcard'))).text();
    mocks.readStorage.mockResolvedValue([]);

    const response = await POST(importRequest({ format: 'vcard', content: vcard }));
    expect(response.status).toBe(200);

    const stored = mocks.writeStorage.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>;
    expect(stored[0]).toMatchObject({
      email: original.email,
      name: original.name,
      phone: original.phone,
      notes: original.notes,
    });
  });

  it('leaves an external CSV untouched by the formula guard', async () => {
    const content = [
      'Email,Name,Phone,Notes',
      'member@example.test,"\'\'цитата","\'+7 999 123-45-67","\'=1+1"',
      '',
    ].join('\n');

    const response = await POST(importRequest({ format: 'csv', content }));

    expect(response.status).toBe(200);
    const stored = mocks.writeStorage.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>;
    expect(stored[0]).toMatchObject({
      name: "''цитата",
      phone: "'+7 999 123-45-67",
      notes: "'=1+1",
    });
  });

  it('round-trips a value that already starts with an apostrophe', async () => {
    const original = contact({ name: "'quoted", notes: '=1+1' });
    mocks.readStorage.mockResolvedValue([original]);

    const csv = await (await GET(exportRequest('csv'))).text();
    mocks.readStorage.mockResolvedValue([]);

    await POST(importRequest({ format: 'csv', content: csv }));

    const stored = mocks.writeStorage.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>;
    expect(stored[0]).toMatchObject({ name: original.name, notes: original.notes });
  });

  it('does not expose the internal failure when storage cannot be written', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.writeStorage.mockRejectedValue(new Error('secret path /var/lib/homemail'));

    const response = await POST(importRequest({
      format: 'csv',
      content: 'Email\nvalid@example.test\n',
    }));
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body).toEqual({ error: 'Internal server error' });
    expect(JSON.stringify(body)).not.toContain('secret path');
    consoleSpy.mockRestore();
  });

  it('does not cut a card whose note mentions END:VCARD', async () => {
    const content = [
      'BEGIN:VCARD',
      'FN:Ann',
      'EMAIL:ann@example.test',
      'NOTE:mentions END:VCARD inline',
      'END:VCARD',
      'BEGIN:VCARD',
      'FN:Bob',
      'EMAIL:bob@example.test',
      'END:VCARD',
    ].join('\r\n');

    const response = await POST(importRequest({ format: 'vcard', content }));

    expect(response.status).toBe(200);
    const stored = mocks.writeStorage.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>;
    expect(stored.map((entry) => entry.email)).toEqual(['ann@example.test', 'bob@example.test']);
    expect(stored[0].notes).toBe('mentions END:VCARD inline');
  });
});
