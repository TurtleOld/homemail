import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { readStorage } from '@/lib/storage';
import { csvCell, HOMEMAIL_CSV_COLUMN, HOMEMAIL_CSV_VERSION } from '@/lib/contacts-csv';
import type { Contact } from '@/lib/types';

/**
 * Escapes a value for a vCard property line.
 *
 * Args:
 *   value: Raw property value.
 *
 * Returns:
 *   The value with backslashes, line breaks and separators escaped, so it
 *   cannot terminate the line it belongs to.
 */
function vcardValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/([;,])/g, '\\$1');
}

function vcardNameParts(name: string): { family: string; given: string } {
  const trimmed = name.trim();
  if (trimmed.includes(',')) {
    const [family, ...rest] = trimmed.split(',');
    return { family: (family ?? '').trim(), given: rest.join(',').trim() };
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return {
    family: parts.length > 1 ? parts.slice(1).join(' ') : '',
    given: parts[0] ?? '',
  };
}

function contactToVCard(contact: Contact): string {
  const lines: string[] = [];
  lines.push('BEGIN:VCARD');
  lines.push('VERSION:3.0');
  if (contact.name) {
    const { family, given } = vcardNameParts(contact.name);
    lines.push(`FN:${vcardValue(contact.name)}`);
    lines.push(`N:${vcardValue(family)};${vcardValue(given)};;;`);
  } else {
    lines.push(`FN:${vcardValue(contact.email)}`);
    lines.push('N:;;;;');
  }
  lines.push(`EMAIL:${vcardValue(contact.email)}`);
  if (contact.phone) {
    lines.push(`TEL:${vcardValue(contact.phone)}`);
  }
  if (contact.notes) {
    lines.push(`NOTE:${vcardValue(contact.notes)}`);
  }
  lines.push('END:VCARD');
  return lines.join('\r\n');
}

export async function GET(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const format = searchParams.get('format') || 'vcard';

    const contacts = await readStorage<Contact[]>(`contacts:${session.accountId}`, []);

    if (format === 'vcard') {
      const vcardContent = contacts.map(contactToVCard).join('\r\n');
      const filename = `contacts_${Date.now()}.vcf`;

      return new NextResponse(vcardContent, {
        headers: {
          'Content-Type': 'text/vcard',
          'Content-Disposition': `attachment; filename="${filename}"`,
        },
      });
    } else if (format === 'csv') {
      const csvLines: string[] = [];
      csvLines.push(['Email', 'Name', 'Phone', 'Notes', HOMEMAIL_CSV_COLUMN].join(','));

      for (const contact of contacts) {
        csvLines.push([
          contact.email,
          contact.name || '',
          contact.phone || '',
          contact.notes || '',
          HOMEMAIL_CSV_VERSION,
        ].map(csvCell).join(','));
      }

      const csvContent = csvLines.join('\r\n');
      const filename = `contacts_${Date.now()}.csv`;

      return new NextResponse(csvContent, {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
        },
      });
    }

    return NextResponse.json({ error: 'Invalid format' }, { status: 400 });
  } catch (error) {
    console.error('[ExportContacts] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
