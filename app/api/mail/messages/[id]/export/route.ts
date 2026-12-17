import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { labelsFromKeywords, loadLabels } from '@/lib/label-store';
import { waitForLegacyMessageLabelsMigration } from '@/lib/label-migration';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

let pdfFontBase64: string | null = null;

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
  const fontPath = path.join(process.cwd(), 'public', 'fonts', 'Geist-Regular.ttf');
  pdfFontBase64 = (await readFile(fontPath)).toString('base64');
  return pdfFontBase64;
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

        const subjectText = `Subject: ${message.subject || '(без темы)'}`;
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

        const bodyText = message.body?.text || message.body?.html?.replace(/<[^>]*>/g, '') || '';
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
