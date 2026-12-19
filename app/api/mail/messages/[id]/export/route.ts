import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { labelsFromKeywords, loadLabels } from '@/lib/label-store';
import { waitForLegacyMessageLabelsMigration } from '@/lib/label-migration';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

let pdfFontBase64: string | null = null;

/**
 * Looks for the bundled font walking up from a starting directory.
 *
 * Args:
 *   startDir: Directory where the upward search begins.
 *
 * Returns:
 *   Absolute font path, or null when no ancestor contains it.
 */
async function findPdfFont(startDir: string): Promise<string | null> {
  let current = startDir;
  for (;;) {
    const candidate = path.join(current, 'public', 'fonts', 'Geist-Regular.ttf');
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Keep walking up until the filesystem root.
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Resolves the absolute path of the bundled Unicode font.
 *
 * Looks next to the current module first so the route does not depend on the
 * process working directory that differs between dev and deployment.
 *
 * Returns:
 *   Absolute path of the font file.
 *
 * Raises:
 *   Error: The bundled font is absent from every ancestor directory.
 */
async function resolvePdfFontPath(): Promise<string> {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const fontPath =
    (await findPdfFont(moduleDir)) ?? (await findPdfFont(process.cwd()));
  if (!fontPath) {
    throw new Error('Geist-Regular.ttf not found');
  }
  return fontPath;
}

/**
 * Loads the Unicode font embedded into exported PDFs.
 *
 * jsPDF's built-in fonts cover Latin only and leave Cyrillic blank, so a font
 * with Cyrillic glyphs travels with the app.
 *
 * Returns:
 *   Base64 content of the font file.
 */
async function loadPdfFont(): Promise<string> {
  if (pdfFontBase64) return pdfFontBase64;
  const fontPath = await resolvePdfFontPath();
  pdfFontBase64 = (await readFile(fontPath)).toString('base64');
  return pdfFontBase64;
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/**
 * Decodes one numeric HTML character reference when it names a Unicode scalar.
 *
 * Args:
 *   digits: Numeric digits of the reference.
 *   radix: Base of the digits, 10 or 16.
 *   fallback: Text kept when the value is outside the valid range.
 *
 * Returns:
 *   The decoded character, or the original reference when it cannot be decoded.
 */
function decodeNumericEntity(digits: string, radix: 10 | 16, fallback: string): string {
  const codePoint = Number.parseInt(digits, radix);
  if (
    !Number.isFinite(codePoint) ||
    codePoint < 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return fallback;
  }
  return String.fromCodePoint(codePoint);
}

/**
 * Decodes the numeric and named HTML entities found in message text.
 *
 * Args:
 *   text: Text extracted from an HTML body.
 *
 * Returns:
 *   Text with HTML entities replaced by their character values.
 */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) =>
      decodeNumericEntity(hex, 16, match),
    )
    .replace(/&#(\d+);/g, (match, decimal: string) =>
      decodeNumericEntity(decimal, 10, match),
    )
    .replace(/&([a-z]+);/gi, (entity, name: string) =>
      NAMED_ENTITIES[name.toLowerCase()] ?? entity,
    );
}

/**
 * Converts HTML body markup into readable plain text for the PDF.
 *
 * Args:
 *   html: Sanitized message body HTML.
 *
 * Returns:
 *   Text with hidden blocks removed and entities decoded.
 */
function htmlToPlainText(html: string): string {
  const withoutHiddenBlocks = html
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*$/gi, ' ');
  const withBreaks = withoutHiddenBlocks
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n');
  const withoutTags = withBreaks.replace(/<[^>]*>/g, '');
  return decodeHtmlEntities(withoutTags)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Turns a message body into plain text suitable for PDF output.
 *
 * Args:
 *   body: Text and HTML body parts of the message.
 *
 * Returns:
 *   Plain text with HTML blocks stripped and entities decoded.
 */
function toPdfBodyText(body: { text?: string; html?: string } | undefined): string {
  if (body?.text) {
    return body.text;
  }
  return body?.html ? htmlToPlainText(body.html) : '';
}

function formatEmailAddress(addr: { email: string; name?: string }): string {
  if (addr.name) {
    return `${addr.name} <${addr.email}>`;
  }
  return addr.email;
}

function formatDateForEmail(date: Date): string {
  return date.toUTCString();
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { id } = await params;
    const searchParams = request.nextUrl.searchParams;
    const format = searchParams.get('format') || 'pdf';

    const provider = getMailProviderForAccount(session.accountId);
    await waitForLegacyMessageLabelsMigration(session.accountId, provider);
    const message = await provider.getMessage(session.accountId, id);

    if (!message) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    const labels = await loadLabels(session.accountId);
    message.labels = labelsFromKeywords(message.keywords, labels);

    if (format === 'pdf') {
      try {
        const { jsPDF } = await import('jspdf');
        const doc = new jsPDF();
        const font = await loadPdfFont();
        doc.addFileToVFS('Geist-Regular.ttf', font);
        doc.addFont('Geist-Regular.ttf', 'Geist', 'normal');
        doc.setFont('Geist');

        let y = 20;
        const pageWidth = doc.internal.pageSize.getWidth();
        const margin = 20;
        const maxWidth = pageWidth - 2 * margin;

        doc.setFontSize(16);
        doc.text('Email Export', margin, y);
        y += 10;

        doc.setFontSize(10);
        const fromText = `From: ${formatEmailAddress(message.from)}`;
        const fromLines = doc.splitTextToSize(fromText, maxWidth);
        doc.text(fromLines, margin, y);
        y += fromLines.length * 7;

        if (message.to && message.to.length > 0) {
          const toText = `To: ${message.to.map(formatEmailAddress).join(', ')}`;
          const toLines = doc.splitTextToSize(toText, maxWidth);
          doc.text(toLines, margin, y);
          y += toLines.length * 7;
        }

        if (message.cc && message.cc.length > 0) {
          const ccText = `Cc: ${message.cc.map(formatEmailAddress).join(', ')}`;
          const ccLines = doc.splitTextToSize(ccText, maxWidth);
          doc.text(ccLines, margin, y);
          y += ccLines.length * 7;
        }

        const subjectText = `Subject: ${message.subject || ''}`;
        const subjectLines = doc.splitTextToSize(subjectText, maxWidth);
        doc.text(subjectLines, margin, y);
        y += subjectLines.length * 7;

        const assignedLabelNames = (message.labels ?? [])
          .map((labelId) => labels.find((label) => label.id === labelId)?.name ?? labelId)
          .filter((name) => name.length > 0);
        if (assignedLabelNames.length > 0) {
          const labelsText = `Labels: ${assignedLabelNames.join(', ')}`;
          const labelsLines = doc.splitTextToSize(labelsText, maxWidth);
          doc.text(labelsLines, margin, y);
          y += labelsLines.length * 7;
        }

        doc.text(`Date: ${formatDateForEmail(new Date(message.date))}`, margin, y);
        y += 10;

        doc.setDrawColor(200, 200, 200);
        doc.line(margin, y, pageWidth - margin, y);
        y += 10;

        const bodyText = toPdfBodyText(message.body);
        const lines = doc.splitTextToSize(bodyText, maxWidth);

        doc.setFontSize(11);
        for (const line of lines) {
          if (y > doc.internal.pageSize.getHeight() - 20) {
            doc.addPage();
            y = 20;
          }
          doc.text(line, margin, y);
          y += 7;
        }

        const filename = `${message.subject || 'message'}.pdf`.replaceAll(/[^a-zA-Z0-9._-]/g, '_');
        const pdfArrayBuffer = doc.output('arraybuffer');

        return new NextResponse(new Uint8Array(pdfArrayBuffer), {
          headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': `attachment; filename="${filename}"`,
          },
        });
      } catch (error) {
        logger.error('[Export PDF] Error:', error);
        return NextResponse.json({ error: 'Failed to generate PDF' }, { status: 500 });
      }
    }

    return NextResponse.json({ error: 'Invalid format' }, { status: 400 });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }

    logger.error('[Export] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
