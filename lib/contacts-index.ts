import type Database from 'better-sqlite3';
import type { Contact } from '@/lib/types';

type Db = Database.Database;

/**
 * Replace the searchable rows of one account in the contacts index.
 *
 * The storage slot remains the source of truth for the full contact documents;
 * this table mirrors the fields contact search filters and orders by, so the
 * search runs in SQLite instead of parsing the whole address book per keystroke.
 *
 * Args:
 *   db: Open database connection; a caller inside a transaction passes its own.
 *   accountId: Account whose contacts are stored.
 *   contacts: Raw slot value; malformed entries are skipped.
 */
export function replaceContactsIndex(db: Db, accountId: string, contacts: unknown): void {
  db.prepare('DELETE FROM contacts WHERE account_id = ?').run(accountId);
  db.prepare('DELETE FROM contacts_fts WHERE account_id = ?').run(accountId);

  if (!Array.isArray(contacts)) {
    return;
  }

  const insert = db.prepare(
    `INSERT INTO contacts (account_id, id, email_lower, name_lower, data, position)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertFts = db.prepare(
    'INSERT INTO contacts_fts (account_id, id, email, name) VALUES (?, ?, ?, ?)',
  );

  // Keep the last document for a repeated id so the base table and its FTS
  // mirror hold exactly one row per contact.
  const entries = new Map<
    string,
    { id: string; email: string; name: string | null; data: string; position: number }
  >();
  contacts.forEach((entry, position) => {
    if (!entry || typeof entry !== 'object') {
      return;
    }

    const contact = entry as Partial<Contact>;
    if (typeof contact.id !== 'string' || contact.id.length === 0) {
      return;
    }

    const email = typeof contact.email === 'string' ? contact.email.toLowerCase() : '';
    const name = typeof contact.name === 'string' ? contact.name.toLowerCase() : null;
    entries.set(contact.id, {
      id: contact.id,
      email,
      name,
      data: JSON.stringify(entry),
      position,
    });
  });

  for (const entry of entries.values()) {
    insert.run(accountId, entry.id, entry.email, entry.name, entry.data, entry.position);
    insertFts.run(accountId, entry.id, entry.email, entry.name ?? '');
  }
}

/**
 * Escape a value for a SQLite LIKE pattern using `\` as the escape character.
 *
 * Args:
 *   value: Raw search text.
 *
 * Returns:
 *   Pattern fragment with `%`, `_` and `\` escaped.
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * Find contacts of one account whose email or name contains the query.
 *
 * Prefix matches on email sort before prefix matches on name, and both before
 * substring matches, matching the order the compose autocomplete expects.
 *
 * Args:
 *   db: Open database connection.
 *   accountId: Account whose contacts are searched.
 *   query: Non-empty search text; callers trim and length-check it.
 *   limit: Maximum rows to return.
 *
 * Returns:
 *   Matching contacts ordered by relevance and email.
 */
export function searchContactsIndex(
  db: Db,
  accountId: string,
  query: string,
  limit: number,
): Contact[] {
  const lowerQuery = query.toLowerCase();
  const escaped = escapeLike(lowerQuery);
  const contains = `%${escaped}%`;
  const starts = `${escaped}%`;

  const selectData = (from: string, matchClause: string) => db
    .prepare(
      `SELECT ${from === 'fts' ? 'c.data' : 'data'}
       FROM ${from === 'fts' ? 'contacts_fts JOIN contacts c ON c.account_id = contacts_fts.account_id AND c.id = contacts_fts.id' : 'contacts'}
       WHERE ${matchClause}
         AND (${from === 'fts' ? 'c.email_lower' : 'email_lower'} LIKE ? ESCAPE '\\'
           OR ${from === 'fts' ? 'c.name_lower' : 'name_lower'} LIKE ? ESCAPE '\\')
       ORDER BY
         CASE
           WHEN ${from === 'fts' ? 'c.email_lower' : 'email_lower'} LIKE ? ESCAPE '\\' THEN 0
           WHEN ${from === 'fts' ? 'c.name_lower' : 'name_lower'} LIKE ? ESCAPE '\\' THEN 1
           ELSE 2
         END,
         ${from === 'fts' ? 'c.email_lower' : 'email_lower'} ASC
       LIMIT ?`,
    );

  let rows: Array<{ data: string }>;
  if (Array.from(query).length >= 3) {
    const ftsQuery = `"${lowerQuery.replace(/"/g, '""')}"`;
    try {
      rows = selectData('fts', 'contacts_fts MATCH ? AND contacts_fts.account_id = ?').all(
        ftsQuery,
        accountId,
        contains,
        contains,
        starts,
        starts,
        limit,
      ) as Array<{ data: string }>;
    } catch {
      rows = selectData('like', 'account_id = ?').all(
        accountId,
        contains,
        contains,
        starts,
        starts,
        limit,
      ) as Array<{ data: string }>;
    }
  } else {
    rows = selectData('like', 'account_id = ?').all(
      accountId,
      contains,
      contains,
      starts,
      starts,
      limit,
    ) as Array<{ data: string }>;
  }

  const contacts: Contact[] = [];
  for (const row of rows) {
    try {
      contacts.push(JSON.parse(row.data) as Contact);
    } catch {
      // A malformed indexed row must not break every search of the account.
    }
  }
  return contacts;
}
