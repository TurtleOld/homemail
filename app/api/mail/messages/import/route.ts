import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { logger } from '@/lib/logger';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import { readBodyWithLimit } from '@/lib/request-body';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import { isBase64 } from '@/lib/attachment-input';
import { simpleParser } from 'mailparser';

const MAX_EML_IMPORT_BYTES = 25 * 1024 * 1024;
const MAX_EML_IMPORT_BODY_BYTES = 35 * 1024 * 1024;

const importSchema = z
  .object({
    emlBase64: z
      .string()
      .min(1)
      .refine(isBase64, {
        message: 'EML content must be base64',
      })
      .optional(),
    emlContent: z.string().min(1).optional(),
    folderId: z.string().optional(),
  })
  .refine((data) => data.emlBase64 !== undefined || data.emlContent !== undefined, {
    message: 'EML content is required',
  });

export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const clientIp = getClientIp(request);
  const rateLimit = checkRateLimit(
    `${session.accountId}:${clientIp}`,
    'mail_import',
    request,
    clientIp
  );
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests', resetAt: rateLimit.resetAt },
      { status: 429 }
    );
  }

  try {
    const rawBody = await readBodyWithLimit(request, MAX_EML_IMPORT_BODY_BYTES);
    if (rawBody === null) {
      return NextResponse.json({ error: 'EML message is too large' }, { status: 413 });
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    const data = importSchema.parse(body);

    const provider = getMailProviderForAccount(session.accountId);

    const emlBuffer =
      data.emlBase64 !== undefined
        ? Buffer.from(data.emlBase64, 'base64')
        : Buffer.from(data.emlContent ?? '', 'utf8');
    if (emlBuffer.length > MAX_EML_IMPORT_BYTES) {
      return NextResponse.json({ error: 'EML message is too large' }, { status: 413 });
    }
    const parsed = await simpleParser(emlBuffer);

    const fromAddr = Array.isArray(parsed.from) 
      ? parsed.from[0]
      : parsed.from?.value?.[0];
    if (!fromAddr) {
      return NextResponse.json({ error: 'Invalid EML: missing From header' }, { status: 400 });
    }
    const from = typeof fromAddr === 'string' ? { address: fromAddr, name: '' } : fromAddr;

    const to = Array.isArray(parsed.to) 
      ? parsed.to.map((addr) => typeof addr === 'string' ? addr : (addr as any).address || addr)
      : parsed.to?.value?.map((addr: any) => typeof addr === 'string' ? addr : addr.address) || [];
    const cc = Array.isArray(parsed.cc)
      ? parsed.cc.map((addr) => typeof addr === 'string' ? addr : (addr as any).address || addr)
      : parsed.cc?.value?.map((addr: any) => typeof addr === 'string' ? addr : addr.address) || [];
    const bcc = Array.isArray(parsed.bcc)
      ? parsed.bcc.map((addr) => typeof addr === 'string' ? addr : (addr as any).address || addr)
      : parsed.bcc?.value?.map((addr: any) => typeof addr === 'string' ? addr : addr.address) || [];

    const subject = parsed.subject || '';
    const html = parsed.html || parsed.textAsHtml || '';
    const text = parsed.text || '';

    const attachments: Array<{ filename: string; mime: string; data: Buffer }> = [];
    if (parsed.attachments) {
      for (const att of parsed.attachments) {
        attachments.push({
          filename: att.filename || att.contentId || 'attachment',
          mime: att.contentType || 'application/octet-stream',
          data: att.content,
        });
      }
    }

    if (typeof provider.importMessage === 'function') {
      const messageId = await provider.importMessage(session.accountId, {
        emlContent: data.emlBase64 !== undefined ? emlBuffer : data.emlContent,
        from: { email: from.address, name: from.name },
        to: to.map((email) => ({ email })),
        cc: cc.length > 0 ? cc.map((email) => ({ email })) : undefined,
        bcc: bcc.length > 0 ? bcc.map((email) => ({ email })) : undefined,
        subject,
        html: html || text,
        date: parsed.date || new Date(),
        attachments: attachments.length > 0 ? attachments : undefined,
        folderId: data.folderId || 'inbox',
      });

      return NextResponse.json({ success: true, messageId });
    }

    return NextResponse.json({ error: 'Import not supported by provider' }, { status: 501 });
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
    logger.error('[Import] Error:', error);
    return NextResponse.json({ error: 'Failed to import message' }, { status: 500 });
  }
}
