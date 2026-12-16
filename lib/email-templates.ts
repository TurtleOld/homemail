export interface TemplateContent {
  subject: string;
  body: string;
  variables?: string[];
}

const TEMPLATE_VARIABLE_PATTERN = /\{\{(\w+)\}\}/g;

/**
 * Lists the unique variables referenced by a template's subject and body.
 *
 * Args:
 *   template: Template content with optional precomputed variables.
 *
 * Returns:
 *   Variable names in first-seen order.
 */
export function extractTemplateVariables(template: TemplateContent): string[] {
  const names = new Set<string>();
  for (const text of [template.subject, template.body]) {
    let match: RegExpExecArray | null;
    TEMPLATE_VARIABLE_PATTERN.lastIndex = 0;
    while ((match = TEMPLATE_VARIABLE_PATTERN.exec(text)) !== null) {
      if (match[1]) names.add(match[1]);
    }
  }
  if (names.size === 0 && template.variables) {
    for (const name of template.variables) {
      if (name) names.add(name);
    }
  }
  return Array.from(names);
}

/**
 * Replaces `{{name}}` placeholders with the provided values.
 *
 * Placeholders without a value stay in place so the author can still fill
 * them in the composer.
 *
 * Args:
 *   text: Template subject or body.
 *   values: Values keyed by variable name.
 *
 * Returns:
 *   Text with known placeholders substituted.
 */
export function substituteTemplateVariables(
  text: string,
  values: Record<string, string>
): string {
  return text.replace(TEMPLATE_VARIABLE_PATTERN, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(values, name)) return match;
    const value = values[name];
    return typeof value === 'string' && value.trim().length > 0 ? value : match;
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Converts plain template body text into safe editor HTML.
 *
 * Args:
 *   body: Template body, usually plain text with line breaks.
 *
 * Returns:
 *   Escaped HTML paragraphs for the rich text editor.
 */
export function templateBodyToHtml(body: string): string {
  if (!body.trim()) return '';
  return `<p>${body
    .split(/\r?\n/)
    .map((line) => escapeHtml(line))
    .join('<br>')}</p>`;
}
