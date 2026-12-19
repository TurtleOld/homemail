import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { readStorage, writeStorage, withStorageLock } from '@/lib/storage';
import type { Contact } from '@/lib/types';

const updateContactSchema = z.object({
  email: z.string().email().optional(),
  name: z.string().max(200).optional(),
  phone: z.string().max(50).optional(),
  notes: z.string().max(1000).optional(),
  groups: z.array(z.string()).optional(),
});

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    const body = await request.json();
    const data = updateContactSchema.parse(body);

    const key = `contacts:${session.accountId}`;

    return await withStorageLock(key, async () => {
      const contacts = await readStorage<Contact[]>(key, []);
      const contactIndex = contacts.findIndex((c) => c.id === id);

      if (contactIndex === -1) {
        return NextResponse.json({ error: 'Contact not found' }, { status: 404 });
      }

      if (data.email) {
        const newEmail = data.email.toLowerCase();
        if (newEmail !== contacts[contactIndex]!.email.toLowerCase()) {
          const existingContact = contacts.find((c) => c.id !== id && c.email.toLowerCase() === newEmail);
          if (existingContact) {
            return NextResponse.json({ error: 'Contact with this email already exists' }, { status: 409 });
          }
        }
      }

      contacts[contactIndex] = {
        ...contacts[contactIndex]!,
        ...data,
        updatedAt: new Date(),
      };

      await writeStorage(key, contacts);

      return NextResponse.json(contacts[contactIndex]);
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    console.error('Error updating contact:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    const key = `contacts:${session.accountId}`;

    return await withStorageLock(key, async () => {
      const contacts = await readStorage<Contact[]>(key, []);
      const filteredContacts = contacts.filter((c) => c.id !== id);

      await writeStorage(key, filteredContacts);

      return NextResponse.json({ success: true });
    });
  } catch (error) {
    console.error('Error deleting contact:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
