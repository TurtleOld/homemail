/**
 * Pure helpers for the native JMAP keywords backing HomeMail labels.
 *
 * A label assignment lives in `Email.keywords` under a `$label_*` keyword; the
 * local label metadata only maps a stable keyword back to its display data.
 */

export const LABEL_KEYWORD_PREFIX = '$label_';

const MAX_LABEL_KEYWORD_LENGTH = 255;
const MAX_LABEL_KEYWORD_SUFFIX_ATTEMPTS = 1000;

const CYRILLIC_TO_LATIN: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};

/**
 * Reduces text to the ASCII slug used inside a label keyword.
 *
 * Args:
 *   value: Label name, id, or search tag value.
 *
 * Returns:
 *   Lowercase letters, digits and underscores, or an empty string when no
 *   usable character remains.
 */
export function slugifyLabelValue(value: string): string {
  const transliterated = value
    .toLowerCase()
    .split('')
    .map((character) => CYRILLIC_TO_LATIN[character] ?? character)
    .join('')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');

  return transliterated
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Derives a fresh keyword for a label.
 *
 * The name makes the keyword readable in other mail clients; the id keeps it
 * stable when the name has no ASCII form.
 *
 * Args:
 *   name: Label display name.
 *   id: Local label id.
 *
 * Returns:
 *   A keyword with the `$label_` prefix.
 */
export function labelKeywordFor(name: string, id: string): string {
  const base = slugifyLabelValue(name) || slugifyLabelValue(id.replace(/^label[_ -]?/i, '')) || 'label';
  return fitLabelKeyword(`${LABEL_KEYWORD_PREFIX}${base}`);
}

/**
 * Cuts a keyword to the maximum JMAP keyword length.
 *
 * Args:
 *   keyword: Full keyword.
 *
 * Returns:
 *   The keyword, shortened only when it exceeds the protocol limit.
 */
function fitLabelKeyword(keyword: string): string {
  if (keyword.length <= MAX_LABEL_KEYWORD_LENGTH) return keyword;
  return keyword.slice(0, MAX_LABEL_KEYWORD_LENGTH).replace(/_+$/g, '');
}

/**
 * Tells whether a keyword is one of HomeMail's label keywords.
 *
 * Args:
 *   keyword: Keyword from `Email.keywords`.
 *
 * Returns:
 *   True when the keyword carries the label prefix and a usable suffix.
 */
export function isLabelKeyword(keyword: string): boolean {
  return (
    keyword.startsWith(LABEL_KEYWORD_PREFIX) &&
    keyword.length > LABEL_KEYWORD_PREFIX.length &&
    keyword.length <= MAX_LABEL_KEYWORD_LENGTH &&
    /^[A-Za-z0-9_$-]+$/.test(keyword)
  );
}

/**
 * Builds a keyword whose base is shortened enough for its suffix to fit.
 *
 * Args:
 *   keyword: Preferred keyword.
 *   suffix: Suffix including its leading underscore.
 *
 * Returns:
 *   A keyword no longer than the protocol limit.
 */
function keywordWithSuffix(keyword: string, suffix: string): string {
  const baseLength = Math.max(0, MAX_LABEL_KEYWORD_LENGTH - suffix.length);
  return `${keyword.slice(0, baseLength)}${suffix}`;
}

/**
 * Appends a numeric suffix until the keyword is unused.
 *
 * Numeric suffixes are tried a bounded number of times before a random suffix
 * takes over, so a collision on a maximum-length keyword cannot spin forever.
 *
 * Args:
 *   keyword: Preferred keyword.
 *   taken: Lowercase keywords already used by the account; extended in place.
 *
 * Returns:
 *   The preferred keyword, or a suffixed variant when it is already taken.
 *
 * Raises:
 *   Error: A unique keyword could not be allocated.
 */
export function uniqueLabelKeyword(keyword: string, taken: Set<string>): string {
  const fitted = fitLabelKeyword(keyword);
  if (!taken.has(fitted.toLowerCase())) {
    taken.add(fitted.toLowerCase());
    return fitted;
  }

  for (let suffix = 2; suffix < MAX_LABEL_KEYWORD_SUFFIX_ATTEMPTS; suffix += 1) {
    const candidate = keywordWithSuffix(fitted, `_${suffix}`);
    const normalized = candidate.toLowerCase();
    if (!taken.has(normalized)) {
      taken.add(normalized);
      return candidate;
    }
  }

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = `_${Math.random().toString(36).slice(2, 8)}`;
    const candidate = keywordWithSuffix(fitted, suffix);
    const normalized = candidate.toLowerCase();
    if (!taken.has(normalized)) {
      taken.add(normalized);
      return candidate;
    }
  }

  throw new Error('Unable to allocate a unique label keyword');
}

/**
 * Turns a search tag value into the keyword it selects.
 *
 * A value that already names a keyword is kept; anything else is reduced to
 * the same slug a label of that name receives.
 *
 * Args:
 *   value: Value typed after `tag:` or sent in a tags condition.
 *
 * Returns:
 *   The keyword to match, or the trimmed value when it has no slug.
 */
export function labelKeywordFromTagValue(value: string): string {
  const trimmed = value.trim();
  if (isLabelKeyword(trimmed)) return trimmed;
  const slug = slugifyLabelValue(trimmed);
  return slug ? `${LABEL_KEYWORD_PREFIX}${slug}` : trimmed;
}

/**
 * Escapes one reference token for a JMAP PatchObject pointer.
 *
 * Args:
 *   keyword: Keyword whose patch path is built.
 *
 * Returns:
 *   A `keywords/<keyword>` path with JSON Pointer escaping applied.
 */
export function keywordPatchPath(keyword: string): string {
  return `keywords/${keyword.replace(/~/g, '~0').replace(/\//g, '~1')}`;
}
