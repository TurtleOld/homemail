import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { Zip, ZipPassThrough } from 'fflate';
import type { MessageSourceHandle } from '@/lib/types';
import { MAX_BULK_EXPORT_IDS } from '@/lib/mail-request-limits';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

const exportSchema = z
  .object({
    messageIds: z.array(z.string().min(1).max(512)).min(1).max(MAX_BULK_EXPORT_IDS),
    format: z.enum(['eml', 'zip']).default('zip'),
  })
  .refine((data) => data.format !== 'eml' || data.messageIds.length === 1, {
    message: 'EML export takes exactly one message',
    path: ['messageIds'],
  });

// Leaves room inside the 255-byte file name limit for the suffix and counter.
const MAX_ENTRY_NAME_LENGTH = 180;

/**
 * Reduces a message part to characters that are safe in a file name.
 *
 * Args:
 *   raw: Subject or id of the message.
 *   fallback: Name to use when nothing printable remains.
 *
 * Returns:
 *   The sanitized part, at most MAX_ENTRY_NAME_LENGTH characters.
 */
function sanitizeNamePart(raw: string, fallback: string): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^[._]+/, '')
    .substring(0, MAX_ENTRY_NAME_LENGTH);
  return cleaned || fallback;
}

/**
 * Builds a file name no other message of the same export can take.
 *
 * The message id is part of the name so that messages of one thread, which
 * usually share the subject, stay apart. Sanitizing can still make two
 * different ids look alike, and archives are frequently unpacked on a
 * case-insensitive file system, so taken names are compared without case and a
 * collision gets a counter instead of replacing the message that held it.
 *
 * Args:
 *   subject: Subject of the message.
 *   messageId: Id of the message.
 *   taken: Names already used by this export, extended with the returned name.
 *
 * Returns:
 *   The file name of the message.
 */
function exportFileName(subject: string, messageId: string, taken: Set<string> = new Set()): string {
  const base = `${sanitizeNamePart(subject.trim(), 'message').substring(0, 120)}_${sanitizeNamePart(
    messageId,
    'message'
  ).substring(0, 40)}`;
  let name = `${base}.eml`;

  for (let index = 2; taken.has(name.toLowerCase()); index += 1) {
    name = `${base}_${index}.eml`;
  }

  taken.add(name.toLowerCase());
  return name;
}

/**
 * Builds the archive of an export as a stream.
 *
 * Each message is read only when the consumer asks for more, so the archive of
 * a large selection is never held in memory: one message, one compressed entry
 * and one chunk of the archive exist at a time.
 *
 * Args:
 *   entries: Names and sources of the messages to export, in archive order.
 *
 * Returns:
 *   The ZIP archive as a byte stream.
 */
function createZipStream(
  entries: Array<{ name: string; source: MessageSourceHandle }>
): ReadableStream<Uint8Array> {
  const pending: Uint8Array[] = [];
  let finished = false;
  let failure: unknown = null;
  let cancelled = false;

  const zip = new Zip((error, data, final) => {
    if (error) {
      failure = error;
      return;
    }
    pending.push(data);
    if (final) finished = true;
  });

  let index = 0;
  let current: ZipPassThrough | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (pending.length === 0) {
          if (failure) {
            controller.error(failure);
            return;
          }

          if (finished) {
            controller.close();
            return;
          }

          if (reader && current) {
            const { done, value } = await reader.read();
            if (done) {
              current.push(new Uint8Array(0), true);
              reader = null;
              current = null;
              continue;
            }
            current.push(value, false);
            continue;
          }

          const next = entries[index];
          if (!next) {
            zip.end();
            continue;
          }

          index += 1;
          current = new ZipPassThrough(next.name);
          zip.add(current);
          const opened = (await next.source.openStream()).getReader();

          // The consumer may have left while the upstream stream was opening:
          // cancel() then had no reader to stop, so the one just opened is the
          // only thing that can still be stopped here.
          if (cancelled) {
            current = null;
            await opened.cancel().catch(() => {});
            return;
          }

          reader = opened;
        }

        controller.enqueue(pending.shift()!);
      } catch (error) {
        await reader?.cancel().catch(() => {});
        reader = null;
        controller.error(error);
      }
    },

    cancel(reason) {
      cancelled = true;
      // Stops the download of the message that was being streamed.
      reader?.cancel(reason).catch(() => {});
    },
  });
}

export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json();
    const data = exportSchema.parse(body);

    const provider = getMailProviderForAccount(session.accountId);
    const sources = await provider.getMessageSources(session.accountId, data.messageIds);

    if (data.format === 'eml') {
      const [messageId] = data.messageIds;
      const source = sources.get(messageId);

      if (!source) {
        return NextResponse.json({ error: 'Message not found' }, { status: 404 });
      }

      const headers = new Headers();
      headers.set('Content-Type', 'message/rfc822');
      headers.set(
        'Content-Disposition',
        `attachment; filename="${exportFileName(source.diagnostics.subject, messageId)}"`
      );
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('Cache-Control', 'private, no-store');

      return new NextResponse(await source.openStream(), { headers });
    }

    // Every source is resolved before the first byte goes out: the reply has
    // to carry the real number of exported messages, and a message deleted
    // since the selection is left out of the archive.
    const names = new Set<string>();
    const entries: Array<{ name: string; source: MessageSourceHandle }> = [];

    for (const messageId of data.messageIds) {
      const source = sources.get(messageId);
      if (!source) continue;
      entries.push({ name: exportFileName(source.diagnostics.subject, messageId, names), source });
    }

    if (entries.length === 0) {
      return NextResponse.json({ error: 'No messages found' }, { status: 404 });
    }

    const filename = `messages_export_${Date.now()}.zip`;
    const headers = new Headers();
    headers.set('Content-Type', 'application/zip');
    headers.set('Content-Disposition', `attachment; filename="${filename}"`);
    headers.set('X-Exported-Count', String(entries.length));
    headers.set('Cache-Control', 'private, no-store');

    return new NextResponse(createZipStream(entries), { headers });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    logger.error('[BulkExport] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
