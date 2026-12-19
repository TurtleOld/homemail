/** Escapes text for safe inclusion in HTML, including attribute contexts. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface PrintDocumentInput {
  subject: string;
  from: string;
  to: string[];
  cc: string[];
  date: string;
  bodyHtml: string;
}

/**
 * Builds the standalone HTML document used for printing a message.
 *
 * Args:
 *   input: Message metadata as plain strings plus already-sanitized body HTML.
 *
 * Returns:
 *   A complete HTML document with every metadata value escaped.
 */
export function buildPrintDocument({
  subject,
  from,
  to,
  cc,
  date,
  bodyHtml,
}: PrintDocumentInput): string {
  const escapedSubject = escapeHtml(subject);
  const title = escapedSubject || 'Letter';
  const heading = escapedSubject || '(no subject)';
  const toLine = to.length > 0 ? `<div><strong>To:</strong> ${escapeHtml(to.join(', '))}</div>` : '';
  const ccLine = cc.length > 0 ? `<div><strong>Cc:</strong> ${escapeHtml(cc.join(', '))}</div>` : '';

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"><title>${title}</title><style>@media print{@page{margin:2cm}body{margin:0;padding:0}}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;max-width:800px;margin:0 auto;padding:20px;line-height:1.6}.header{border-bottom:2px solid #e0e0e0;padding-bottom:15px;margin-bottom:20px}.header h1{margin:0 0 10px 0;font-size:20px}.header-info{font-size:12px;color:#666}.header-info div{margin:5px 0}.content{margin-top:20px}</style></head><body><div class="header"><h1>${heading}</h1><div class="header-info"><div><strong>From:</strong> ${escapeHtml(from)}</div>${toLine}${ccLine}<div><strong>Date:</strong> ${escapeHtml(date)}</div></div></div><div class="content">${bodyHtml}</div></body></html>`;
}
