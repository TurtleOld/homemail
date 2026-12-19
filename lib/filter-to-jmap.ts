import type { FilterGroup, FilterCondition, QuickFilterType } from './types';
import { isLabelKeyword, labelKeywordFromTagValue } from './label-keywords';

/**
 * Conversion of search conditions into the JMAP filter shape of RFC 8621.
 *
 * A JMAP filter is either a condition object naming fields or an operator node
 * combining child filters; the conversion returns whichever form expresses the
 * search faithfully.
 */

/** Leaf of a JMAP filter tree: one condition object (RFC 8621, section 5.5). */
export interface JMAPEmailFilter {
  inMailbox?: string;
  inMailboxOtherThan?: string[];
  text?: string;
  body?: string;
  hasAttachment?: boolean;
  hasKeyword?: string;
  notKeyword?: string;
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  header?: string[];
  after?: string;
  before?: string;
  minSize?: number;
  maxSize?: number;
}

/** JMAP filter tree node combining child filters with AND, OR or NOT. */
export interface JMAPFilterOperator {
  operator: 'AND' | 'OR' | 'NOT';
  conditions: JMAPFilter[];
}

export type JMAPFilter = JMAPEmailFilter | JMAPFilterOperator;

/**
 * Tells a filter operator node from a plain condition object.
 *
 * Args:
 *   filter: Filter to inspect.
 *
 * Returns:
 *   True when the filter combines child filters instead of naming fields.
 */
export function isFilterOperator(filter: JMAPFilter): filter is JMAPFilterOperator {
  return 'operator' in filter && Array.isArray(filter.conditions);
}

/**
 * Combines JMAP filters into one AND filter.
 *
 * Distinct fields are merged into a single condition so a filter stays as flat
 * as a hand-written one; repeated fields become separate conditions, because a
 * condition object can only carry one value per field.
 *
 * Args:
 *   filters: Filters to combine; nullish entries are ignored.
 *
 * Returns:
 *   The combined filter, or an empty condition when nothing was given.
 */
export function andFilters(filters: Array<JMAPFilter | null | undefined>): JMAPFilter {
  const merged: JMAPEmailFilter = {};
  const flat = merged as Record<string, unknown>;
  const separate: JMAPFilter[] = [];

  for (const filter of filters) {
    if (!filter) continue;

    if (isFilterOperator(filter)) {
      separate.push(filter);
      continue;
    }

    for (const [field, value] of Object.entries(filter)) {
      if (!(field in flat)) {
        flat[field] = value;
      } else if (flat[field] !== value) {
        separate.push({ [field]: value } as JMAPEmailFilter);
      }
    }
  }

  const parts: JMAPFilter[] = Object.keys(merged).length > 0 ? [merged] : [];
  parts.push(...separate);

  if (parts.length === 0) return {};
  if (parts.length === 1) return parts[0];
  return { operator: 'AND', conditions: parts };
}

/**
 * Flattens every condition of a filter tree into one object.
 *
 * Callers use it to read the quick-filter and folder fields back out of a
 * filter they built, whatever shape that filter took.
 *
 * Args:
 *   filter: Filter tree to read.
 *
 * Returns:
 *   A condition object holding the fields of every condition in the tree.
 */
export function collectFilterConditions(filter: JMAPFilter): JMAPEmailFilter {
  if (!isFilterOperator(filter)) return filter;

  return filter.conditions.reduce<JMAPEmailFilter>(
    (collected, condition) => ({ ...collected, ...collectFilterConditions(condition) }),
    {}
  );
}

/**
 * Tells whether a filter carries a mailbox constraint that covers all of it.
 *
 * A conjunction is covered when one of its conditions is, because that one
 * restricts the whole conjunction; a disjunction only when every branch is.
 * A negation and an exclusion never count, since they only say where mail is
 * not; those still need the listed mailbox added to scope the result.
 *
 * Args:
 *   filter: Filter tree to inspect.
 *
 * Returns:
 *   True when every message the filter selects is already tied to a mailbox.
 */
function isFullyScoped(filter: JMAPFilter): boolean {
  if (!isFilterOperator(filter)) {
    return Boolean(filter.inMailbox);
  }

  if (filter.operator === 'AND') return filter.conditions.some(isFullyScoped);
  if (filter.operator === 'OR') return filter.conditions.every(isFullyScoped);
  return false;
}

/**
 * Tells whether any condition of a filter tree names a mailbox.
 *
 * Args:
 *   filter: Filter tree to inspect.
 *
 * Returns:
 *   True when a mailbox constraint appears anywhere in the tree.
 */
function hasAnyMailbox(filter: JMAPFilter): boolean {
  if (!isFilterOperator(filter)) {
    return Boolean(filter.inMailbox || filter.inMailboxOtherThan?.length);
  }

  return filter.conditions.some(hasAnyMailbox);
}

/**
 * Applies the mailbox being listed to every part of a filter that lacks one.
 *
 * A folder named in one branch of an `OR` must not lift the restriction from
 * the other branches, or searching `folder:x OR from:a` in the inbox would
 * match mail from `a` across the whole account. A conjunction that already
 * names a mailbox keeps its own siblings untouched, so a nested
 * `OR(folder:archive, from:a)` is scoped branch by branch while a
 * `subject:invoice` next to it still applies to both branches.
 *
 * Args:
 *   filter: Filter tree to scope.
 *   mailboxId: Mailbox being listed.
 *
 * Returns:
 *   The scoped filter tree.
 */
function scopeToMailbox(filter: JMAPFilter, mailboxId: string): JMAPFilter {
  if (isFullyScoped(filter)) return filter;

  if (isFilterOperator(filter)) {
    if (filter.operator === 'OR') {
      return {
        ...filter,
        conditions: filter.conditions.map((branch) => scopeToMailbox(branch, mailboxId)),
      };
    }

    if (filter.operator === 'AND') {
      if (!hasAnyMailbox(filter)) {
        return andFilters([filter, { inMailbox: mailboxId }]);
      }

      return {
        ...filter,
        conditions: filter.conditions.map((condition) =>
          hasAnyMailbox(condition) && !isFullyScoped(condition)
            ? scopeToMailbox(condition, mailboxId)
            : condition
        ),
      };
    }
  }

  return andFilters([filter, { inMailbox: mailboxId }]);
}

/**
 * Tells whether any condition of a filter tree names a folder.
 *
 * Args:
 *   group: Filter tree to inspect.
 *
 * Returns:
 *   True when a folder condition appears anywhere in the tree.
 */
export function hasFolderCondition(group: FilterGroup | undefined): boolean {
  if (!group) return false;
  return (
    group.conditions.some((condition) => condition.field === 'folder') ||
    (group.groups?.some((subGroup) => hasFolderCondition(subGroup)) ?? false)
  );
}

/**
 * Converts the search state of a mailbox list request into a JMAP filter.
 *
 * Args:
 *   filterGroup: Conditions entered in the search box, grouped by logic.
 *   quickFilter: Sidebar quick filter, if one is active.
 *   securityFilter: Authentication results to require on received messages.
 *   folderId: Mailbox being listed; a branch naming its own folder keeps it.
 *   resolveFolderId: Maps a folder role or name to its mailbox id.
 *
 * Returns:
 *   A condition object, or a filter operator tree once the search needs OR.
 */
export function convertFilterToJMAP(
  filterGroup?: FilterGroup,
  quickFilter?: QuickFilterType,
  securityFilter?: any,
  folderId?: string,
  resolveFolderId?: (value: string) => string
): JMAPFilter {
  const parts: JMAPFilter[] = [];

  if (quickFilter) {
    const quickFilterCondition = convertQuickFilter(quickFilter);
    if (quickFilterCondition) parts.push(quickFilterCondition);
  }

  if (filterGroup) {
    const groupFilter = convertFilterGroup(filterGroup, resolveFolderId);
    if (groupFilter) {
      parts.push(folderId ? scopeToMailbox(groupFilter, folderId) : groupFilter);
    }
  }

  if (securityFilter) {
    parts.push(...convertSecurityFilter(securityFilter));
  }

  if (folderId && !parts.some(isFullyScoped)) {
    parts.push({ inMailbox: folderId });
  }

  return andFilters(parts);
}

/**
 * Maps a sidebar quick filter onto the JMAP keyword it selects.
 *
 * Args:
 *   quickFilter: Active quick filter.
 *
 * Returns:
 *   The matching condition, or null for a filter JMAP cannot express.
 */
function convertQuickFilter(quickFilter: QuickFilterType): JMAPEmailFilter | null {
  switch (quickFilter) {
    case 'unread':
      return { notKeyword: '$seen' };
    case 'read':
      return { hasKeyword: '$seen' };
    case 'hasAttachments':
      return { hasAttachment: true };
    case 'starred':
      return { hasKeyword: '$flagged' };
    case 'important':
      return { hasKeyword: '$important' };
    default:
      return null;
  }
}

/**
 * Converts one search group into a JMAP filter tree.
 *
 * Conditions of one group are conjunctive unless the group says `OR`; sub-groups
 * keep their own logic.
 *
 * Args:
 *   group: Search group to convert.
 *   resolveFolderId: Maps a folder role or name to its mailbox id.
 *
 * Returns:
 *   The group as a filter, or null when it holds no convertible condition.
 */
function convertFilterGroup(
  group: FilterGroup,
  resolveFolderId?: (value: string) => string
): JMAPFilter | null {
  const conditions: JMAPFilter[] = [];
  const conditionFilters = group.conditions
    .map((condition) => convertCondition(condition, resolveFolderId))
    .filter((condition): condition is JMAPFilter => condition !== null);
  conditions.push(...conditionFilters);

  for (const subGroup of group.groups ?? []) {
    const subGroupFilter = convertFilterGroup(subGroup, resolveFolderId);
    if (subGroupFilter) conditions.push(subGroupFilter);
  }

  if (conditions.length === 0) return null;
  if (conditions.length === 1) return conditions[0];
  if (group.logic === 'OR') {
    return { operator: 'OR', conditions };
  }

  return andFilters(conditions);
}

/**
 * Reads a condition value as text.
 *
 * Args:
 *   value: Value of the condition.
 *
 * Returns:
 *   The value as a string.
 */
function textValue(value: FilterCondition['value']): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return String(value);
}

/**
 * Converts a text field condition into a JMAP condition or its negation.
 *
 * JMAP text fields have no prefix or suffix operators, so those are matched as
 * their literal text; wildcard patterns lose their wildcard markers so the
 * server searches the remaining substring.
 *
 * Args:
 *   field: Address, subject or body field to match.
 *   condition: Condition of the search.
 *
 * Returns:
 *   The matching JMAP condition, or null when the operator cannot be expressed.
 */
function convertTextCondition(
  field: 'from' | 'to' | 'cc' | 'bcc' | 'subject' | 'body',
  condition: FilterCondition
): JMAPFilter | null {
  const { operator, value } = condition;

  if (operator === 'notIn') {
    const inner = convertTextCondition(field, { ...condition, operator: 'contains' });
    return inner ? { operator: 'NOT', conditions: [inner] } : null;
  }

  if (
    operator !== 'contains' &&
    operator !== 'equals' &&
    operator !== 'startsWith' &&
    operator !== 'endsWith' &&
    operator !== 'matches'
  ) {
    return null;
  }

  const text =
    operator === 'matches' ? textValue(value).replace(/[*?]+/g, '') : textValue(value);
  if (operator === 'matches' && !text) {
    return null;
  }

  return { [field]: text } as JMAPEmailFilter;
}

/**
 * Reads a condition date.
 *
 * Args:
 *   value: Date from the condition, as text, a Date or a timestamp.
 *
 * Returns:
 *   The date, or null when it cannot be parsed.
 */
function dateValue(value: FilterCondition['value']): Date | null {
  const date =
    typeof value === 'string'
      ? new Date(value)
      : value instanceof Date
        ? value
        : typeof value === 'number'
          ? new Date(value)
          : null;

  return date && !Number.isNaN(date.getTime()) ? date : null;
}

/**
 * Formats Unix seconds as a JMAP UTC date.
 *
 * Args:
 *   seconds: Whole seconds since the Unix epoch.
 *
 * Returns:
 *   The instant as `YYYY-MM-DDTHH:MM:SSZ`.
 */
function utcSeconds(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/\.000Z$/, 'Z');
}

function numberValue(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Maps a `status` condition onto the JMAP keyword it means.
 *
 * Args:
 *   value: Status value of the condition.
 *
 * Returns:
 *   The keyword the status requires or forbids, or null for an unknown status.
 */
function keywordForStatus(value: string): { keyword?: string; absent?: string } | null {
  switch (value) {
    case 'unread':
      return { absent: '$seen' };
    case 'read':
      return { keyword: '$seen' };
    case 'starred':
      return { keyword: '$flagged' };
    case 'important':
      return { keyword: '$important' };
    default:
      return null;
  }
}

/**
 * Converts a label tag condition into native JMAP keyword checks.
 *
 * Args:
 *   condition: Tag condition from the search box or a saved rule.
 *
 * Returns:
 *   Keyword filter requiring or forbidding the label keywords, or null when
 *   the operator is not meaningful for an exact label membership.
 */
function convertTagCondition(condition: FilterCondition): JMAPFilter | null {
  const { operator, value } = condition;
  if (
    operator !== 'equals' &&
    operator !== 'contains' &&
    operator !== 'in' &&
    operator !== 'notIn'
  ) {
    return null;
  }

  const rawValues = (Array.isArray(value) ? value : [textValue(value)])
    .map((entry) => String(entry).trim())
    .filter(Boolean);
  if (rawValues.length === 0) return null;

  const keywords = Array.from(
    new Set(rawValues.map((entry) => labelKeywordFromTagValue(entry)))
  ).filter((keyword) => isLabelKeyword(keyword));
  if (keywords.length === 0) return null;
  const negated = operator === 'notIn';
  const filters = keywords.map(
    (keyword): JMAPEmailFilter => (negated ? { notKeyword: keyword } : { hasKeyword: keyword })
  );
  if (filters.length === 1) return filters[0]!;
  return { operator: negated ? 'AND' : 'OR', conditions: filters };
}

/**
 * Converts one search condition into a JMAP condition.
 *
 * Args:
 *   condition: Condition from the search box or a saved rule.
 *
 * Returns:
 *   The matching JMAP condition, or null when JMAP cannot express it.
 */
function convertCondition(
  condition: FilterCondition,
  resolveFolderId?: (value: string) => string
): JMAPFilter | null {
  const { field, operator, value } = condition;

  switch (field) {
    case 'from':
    case 'to':
    case 'cc':
    case 'bcc':
    case 'subject':
    case 'body':
      return convertTextCondition(field, condition);
    case 'date': {
      const date = dateValue(value);
      if (!date) return null;

      // Stalwart keeps timestamps in whole seconds and compares `after` and
      // `before` strictly, so each bound moves to the second that makes the
      // strict comparison select exactly the messages the operator means.
      const secondFloor = Math.floor(date.getTime() / 1000);
      const secondCeil = Math.ceil(date.getTime() / 1000);

      if (operator === 'gte') return { after: utcSeconds(secondCeil - 1) };
      if (operator === 'gt') return { after: utcSeconds(secondFloor) };
      if (operator === 'lt') return { before: utcSeconds(secondCeil) };
      if (operator === 'lte') return { before: utcSeconds(secondFloor + 1) };
      return null;
    }
    case 'size': {
      const size = numberValue(value);
      if (operator === 'gte') return size === null ? null : { minSize: size };
      if (operator === 'gt') return size === null ? null : { minSize: size + 1 };
      if (operator === 'lt') return size === null ? null : { maxSize: size };
      if (operator === 'lte') return size === null ? null : { maxSize: size + 1 };
      if (operator === 'equals') {
        return size === null ? null : { minSize: size, maxSize: size + 1 };
      }
      if (operator === 'between' && typeof value === 'object' && 'from' in value && 'to' in value) {
        const minSize = numberValue(value.from);
        const maxSize = numberValue(value.to);
        return minSize === null || maxSize === null ? null : { minSize, maxSize: maxSize + 1 };
      }
      return null;
    }
    case 'status': {
      if (operator !== 'equals' && operator !== 'notIn') return null;
      const keyword = keywordForStatus(textValue(value));
      if (!keyword) return null;
      const inverted = operator === 'notIn';
      if (keyword.absent) {
        return inverted ? { hasKeyword: keyword.absent } : { notKeyword: keyword.absent };
      }
      return inverted ? { notKeyword: keyword.keyword } : { hasKeyword: keyword.keyword };
    }
    case 'attachment':
      if (textValue(value) !== 'true') return null;
      if (operator === 'equals') return { hasAttachment: true };
      if (operator === 'notIn') return { hasAttachment: false };
      return null;
    case 'folder': {
      const resolve = resolveFolderId ?? ((folder: string) => folder);
      const folders = (Array.isArray(value) ? value : [textValue(value)])
        .filter(Boolean)
        .map(resolve);
      if (operator === 'equals' && typeof value === 'string') {
        return { inMailbox: resolve(value) };
      }
      if (operator === 'notIn' && folders.length > 0) {
        return { inMailboxOtherThan: folders };
      }
      return null;
    }
    case 'tags':
      return convertTagCondition(condition);
    default:
      return null;
  }
}

/**
 * Builds the header conditions of a security filter.
 *
 * Args:
 *   securityFilter: Authentication results the user wants to require.
 *
 * Returns:
 *   One RFC 8621 header condition per required result, in the order given.
 */
function convertSecurityFilter(securityFilter: any): JMAPEmailFilter[] {
  const conditions: JMAPEmailFilter[] = [];

  if (securityFilter.spf) {
    conditions.push({ header: ['Authentication-Results', `spf=${securityFilter.spf}`] });
  }
  if (securityFilter.dkim) {
    conditions.push({ header: ['Authentication-Results', `dkim=${securityFilter.dkim}`] });
  }
  if (securityFilter.dmarc) {
    conditions.push({ header: ['Authentication-Results', `dmarc=${securityFilter.dmarc}`] });
  }
  if (securityFilter.dangerousAttachments) {
    conditions.push({ header: ['X-Dangerous-Attachment', 'true'] });
  }

  return conditions;
}
