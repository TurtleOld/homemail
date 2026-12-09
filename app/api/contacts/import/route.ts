import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { readStorage, writeStorage, withStorageLock } from '@/lib/storage';
import { contactSchema } from '@/lib/contact-schema';
import { isHomemailCsvRow, unescapeCsvCell } from '@/lib/contacts-csv';
import { readBodyWithLimit } from '@/lib/request-body';
import type { Contact } from '@/lib/types';
import { parse } from 'csv-parse/sync';

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_IMPORTED_CONTACTS = 5000;

const importSchema = z.object({
  content: z.string().min(1).max(MAX_IMPORT_BYTES),
  format: z.enum(['vcard', 'csv']),
});

/**
 * Reverses the escaping applied by the vCard exporter.
 *
 * Args:
 *   value: Raw vCard property value.
 *
 * Returns:
 *   The unescaped value, with `\n` restored to a line break.
 */
function unescapeVCardValue(value: string): string {
  return value.replace(/\\([\\,;nN])/g, (_match, escaped: string) =>
    escaped === 'n' || escaped === 'N' ? '\n' : escaped
  );
}

function parseVCard(content: string): Contact[] {
  const contacts: Contact[] = [];
  // A note may mention END:VCARD; only a whole line ends a card.
  const vcards = content.split(/(?:^|\r?\n)END:VCARD(?:\r?\n|$)/i);
  
  for (const vcard of vcards) {
    if (!vcard.trim()) continue;
    
    const lines = vcard.split(/\r?\n/);
    let email = '';
    let name = '';
    let phone = '';
    let notes = '';
    
    for (const line of lines) {
      if (line.startsWith('EMAIL:')) {
        email = unescapeVCardValue(line.substring(6).trim());
      } else if (line.startsWith('FN:')) {
        name = unescapeVCardValue(line.substring(3).trim());
      } else if (line.startsWith('TEL:')) {
        phone = unescapeVCardValue(line.substring(4).trim());
      } else if (line.startsWith('NOTE:')) {
        notes = unescapeVCardValue(line.substring(5).trim());
      }
    }
    
    if (email) {
      contacts.push({
        id: `contact_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`,
        email,
        name: name || undefined,
        phone: phone || undefined,
        notes: notes || undefined,
        groups: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
  }
  
  return contacts;
}

function parseCSV(content: string): Contact[] {
  const contacts: Contact[] = [];

  try {
    const records = parse(content, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    }) as Record<string, string>[];
    
    for (const record of records) {
      const email = record.Email || record.email || record.EMAIL;
      if (!email) continue;

      const name = record.Name || record.name || record.NAME || '';
      const phone = record.Phone || record.phone || record.PHONE || '';
      const notes = record.Notes || record.notes || record.NOTES || '';
      // Only HomeMail's own export carries the guard that has to be undone.
      const cell = isHomemailCsvRow(record) ? unescapeCsvCell : (value: string) => value;

      contacts.push({
        id: `contact_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`,
        email: cell(email.trim()),
        name: cell(name.trim()) || undefined,
        phone: cell(phone.trim()) || undefined,
        notes: cell(notes.trim()) || undefined,
        groups: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
  } catch (error) {
    throw new Error(`Failed to parse CSV: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
  
  return contacts;
}

export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const rawBody = await readBodyWithLimit(request, MAX_IMPORT_BYTES);
    if (rawBody === null) {
      return NextResponse.json({ error: 'Import file is too large' }, { status: 400 });
    }

    const data = importSchema.parse(rawBody ? JSON.parse(rawBody) : {});

    if (Buffer.byteLength(data.content, 'utf8') > MAX_IMPORT_BYTES) {
      return NextResponse.json({ error: 'Import file is too large' }, { status: 400 });
    }

    let contacts: Contact[];
    
    if (data.format === 'vcard') {
      contacts = parseVCard(data.content);
    } else if (data.format === 'csv') {
      contacts = parseCSV(data.content);
    } else {
      return NextResponse.json({ error: 'Invalid format' }, { status: 400 });
    }

    if (contacts.length === 0) {
      return NextResponse.json({ error: 'No contacts found in file' }, { status: 400 });
    }

    if (contacts.length > MAX_IMPORTED_CONTACTS) {
      return NextResponse.json({ error: 'Too many contacts in file' }, { status: 400 });
    }

    const validContacts = contacts.filter((contact) => contactSchema.safeParse(contact).success);

    if (validContacts.length === 0) {
      return NextResponse.json({ error: 'No valid contacts found in file' }, { status: 400 });
    }

    const rejectedCount = contacts.length - validContacts.length;
    const key = `contacts:${session.accountId}`;

    return await withStorageLock(key, async () => {
      const existingContacts = await readStorage<Contact[]>(key, []);
      const existingEmails = new Set(existingContacts.map((c) => c.email.toLowerCase()));

      let importedCount = 0;
      let skippedCount = 0;

      for (const contact of validContacts) {
        if (existingEmails.has(contact.email.toLowerCase())) {
          skippedCount++;
          continue;
        }

        existingContacts.push(contact);
        existingEmails.add(contact.email.toLowerCase());
        importedCount++;
      }

      await writeStorage(key, existingContacts);

      return NextResponse.json({
        success: true,
        imported: importedCount,
        skipped: skippedCount,
        rejected: rejectedCount,
        total: contacts.length,
      });
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    console.error('[ImportContacts] Error:', error);
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Internal server error' }, { status: 500 });
  }
}
