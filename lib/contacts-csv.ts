/**
 * The CSV dialect HomeMail exports and imports.
 *
 * Every exported row carries a format column, so the importer can undo the
 * spreadsheet-formula guard for HomeMail's own files while the document stays
 * valid RFC 4180 CSV for every other tool.
 */

export const HOMEMAIL_CSV_COLUMN = 'HomeMailFormat';
export const HOMEMAIL_CSV_VERSION = 'v1';

const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;

/**
 * Renders one CSV cell, quoting it and defusing spreadsheet formulas.
 *
 * Args:
 *   value: Raw cell text.
 *
 * Returns:
 *   The quoted cell, with a second apostrophe in front when a spreadsheet
 *   would otherwise treat it as a formula or the value already starts with one.
 */
export function csvCell(value: string): string {
  const needsGuard = CSV_FORMULA_PREFIX.test(value) || value.startsWith("'");
  const neutralized = needsGuard ? `'${value}` : value;
  return `"${neutralized.replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
}

/**
 * Reverses the spreadsheet-formula guard applied by `csvCell`.
 *
 * Args:
 *   value: Raw CSV cell from a HomeMail export.
 *
 * Returns:
 *   The cell without the apostrophe the exporter added, leaving a literal
 *   leading apostrophe in place.
 */
export function unescapeCsvCell(value: string): string {
  return /^''|^'[=+\-@\t\r]/.test(value) ? value.slice(1) : value;
}

/**
 * Tells whether a parsed CSV row came from a HomeMail export.
 *
 * Args:
 *   row: Record parsed with the header row as keys.
 *
 * Returns:
 *   True when the row carries the HomeMail format marker.
 */
export function isHomemailCsvRow(row: Record<string, string>): boolean {
  return row[HOMEMAIL_CSV_COLUMN] === HOMEMAIL_CSV_VERSION;
}
