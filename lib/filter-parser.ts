import type {
  FilterGroup,
  FilterCondition,
  FilterField,
  FilterOperator,
  QuickFilterType,
  MessageFilter,
} from './types';

/**
 * Quick-filter predicates keyed by the value a query token lifts to.
 *
 * The values follow the `status` field convention the rule engine evaluates, so
 * one condition shape covers both the search box and saved rules, and a typed
 * predicate can join an active quick filter as an ordinary condition.
 */
const QUICK_FILTER_PREDICATES: Record<QuickFilterType, FilterCondition> = {
  unread: { field: 'status', operator: 'equals', value: 'unread' },
  read: { field: 'status', operator: 'equals', value: 'read' },
  starred: { field: 'status', operator: 'equals', value: 'starred' },
  important: { field: 'status', operator: 'equals', value: 'important' },
  hasAttachments: { field: 'attachment', operator: 'equals', value: 'true' },
};

/**
 * Routes a free-text query either to the provider as text or through the parser.
 *
 * Clients send structured expressions such as `from:a OR from:b` in the same
 * field as plain words, and the server never parses `after:`-style text: only a
 * query with typed predicates becomes a filter, everything else keeps searching
 * every field. A structured query becomes a filter joined with the one already
 * in the request, and its raw text is never sent as a text search as well.
 *
 * Args:
 *   query: Raw query from the request.
 *   messageFilter: Filter the client sent separately, if any.
 *
 * Returns:
 *   The text left to search as-is and the filter to apply.
 */
export function resolveQuerySearch(
  query: string | undefined,
  messageFilter?: MessageFilter
): { q?: string; messageFilter?: MessageFilter } {
  if (!query || !FilterQueryParser.isStructured(query)) {
    return { q: query, messageFilter };
  }

  const parsed = FilterQueryParser.parse(query);
  if (!parsed.filterGroup && !parsed.quickFilter) {
    return { q: query, messageFilter };
  }

  const sidebarQuickFilter = messageFilter?.quickFilter;
  let filterGroup = parsed.filterGroup ?? messageFilter?.filterGroup;

  if (
    messageFilter?.filterGroup &&
    parsed.filterGroup &&
    !areFilterGroupsEqual(messageFilter.filterGroup, parsed.filterGroup)
  ) {
    filterGroup = {
      logic: 'AND',
      conditions: [],
      groups: [messageFilter.filterGroup, parsed.filterGroup],
    };
  }

  let quickFilter = parsed.quickFilter ?? messageFilter?.quickFilter;

  // The sidebar slot holds one quick filter, so a different predicate typed into
  // the query would replace the one the user picked. Both become conditions of
  // the same AND group instead, and the group already in the request keeps its
  // own logic as a nested group.
  if (sidebarQuickFilter && parsed.quickFilter && sidebarQuickFilter !== parsed.quickFilter) {
    filterGroup = {
      logic: 'AND',
      conditions: [
        QUICK_FILTER_PREDICATES[sidebarQuickFilter],
        QUICK_FILTER_PREDICATES[parsed.quickFilter],
      ],
      ...(filterGroup ? { groups: [filterGroup] } : {}),
    };
    quickFilter = undefined;
  }

  // The structured query is already represented by the filter, so its raw text
  // must never reach the provider as a text search too.
  return {
    messageFilter: {
      ...messageFilter,
      filterGroup,
      quickFilter,
    },
  };
}

/**
 * Tells whether two filter groups describe the same filter.
 *
 * Args:
 *   left: First group.
 *   right: Second group.
 *
 * Returns:
 *   True when both serialize to the same tree.
 */
function areFilterGroupsEqual(left: FilterGroup, right: FilterGroup): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export class FilterQueryParser {
  private static readonly FIELD_PREFIXES: Record<string, FilterField> = {
    'from': 'from',
    'to': 'to',
    'cc': 'cc',
    'bcc': 'bcc',
    'subject': 'subject',
    'body': 'body',
    'date': 'date',
    'folder': 'folder',
    'tag': 'tags',
    'tags': 'tags',
    'size': 'size',
    'message-id': 'messageId',
    'messageid': 'messageId',
    'id': 'messageId',
  };

  private static readonly QUICK_FILTERS: Record<string, QuickFilterType> = {
    'has:attachment': 'hasAttachments',
    'has:attachments': 'hasAttachments',
    'is:unread': 'unread',
    'is:read': 'read',
    'is:starred': 'starred',
    'is:important': 'important',
  };

  /**
   * Quick-filter tokens as conditions, for a query whose branches must keep them.
   *
   * The values follow the `status` field convention the rule engine evaluates,
   * so one condition shape covers both the search box and saved rules.
   */
  private static readonly QUICK_FILTER_CONDITIONS: Record<string, FilterCondition> = {
    'is:unread': QUICK_FILTER_PREDICATES.unread,
    'is:read': QUICK_FILTER_PREDICATES.read,
    'is:starred': QUICK_FILTER_PREDICATES.starred,
    'is:important': QUICK_FILTER_PREDICATES.important,
    'has:attachment': QUICK_FILTER_PREDICATES.hasAttachments,
    'has:attachments': QUICK_FILTER_PREDICATES.hasAttachments,
  };

  /**
   * Parses a search box query into a quick filter and Boolean groups.
   *
   * A quick filter applies to the whole result set, so it is lifted out only
   * when the query is a plain conjunction. In a query with `AND` or `OR` it
   * stays a condition of its own branch, or `from:a OR is:unread` would turn
   * into unread mail from `a`.
   *
   * Args:
   *   query: Raw query typed by the user.
   *
   * Returns:
   *   The lifted quick filter and the parsed groups, either possibly absent.
   */
  static parse(query: string): { quickFilter?: QuickFilterType; filterGroup?: FilterGroup } {
    if (!query || !query.trim()) {
      return {};
    }

    const quickPredicates = this.quickPredicates(query);

    if (this.hasBooleanOperator(query) || quickPredicates.length > 1) {
      return { filterGroup: this.parseFilterGroup(query) };
    }

    if (quickPredicates.length === 1) {
      const [predicate] = quickPredicates;
      const remainingQuery = this.dropSegment(query, predicate);

      return {
        quickFilter: this.QUICK_FILTERS[predicate],
        filterGroup: this.parseFilterGroup(remainingQuery),
      };
    }

    return { filterGroup: this.parseFilterGroup(query) };
  }

  /**
   * Tells whether a query carries typed predicates instead of plain words.
   *
   * Callers use it to decide whether to search the query as text or to parse it
   * into filter conditions; plain words must keep searching every field.
   *
   * Args:
   *   query: Raw query typed by the user.
   *
   * Returns:
   *   True when the query uses a Boolean operator or a known predicate.
   */
  static isStructured(query: string): boolean {
    return this.tokenize(query).some((token) => {
      const upper = token.toUpperCase();
      if (upper === 'AND' || upper === 'OR') return true;

      const normalized = token.replace(/^[!-]/, '');
      const fieldMatch = normalized.match(/^([a-z-]+):/i);
      if (!fieldMatch) return false;

      const field = fieldMatch[1].toLowerCase();
      return (
        Boolean(this.FIELD_PREFIXES[field]) ||
        field === 'after' ||
        field === 'before' ||
        normalized.toLowerCase() in this.QUICK_FILTER_CONDITIONS
      );
    });
  }

  /**
   * Tells whether a query combines conditions with `AND` or `OR`.
   *
   * Args:
   *   query: Raw query typed by the user.
   *
   * Returns:
   *   True when either operator appears outside quotes.
   */
  private static hasBooleanOperator(query: string): boolean {
    return this.segments(query).some((segment) => {
      const upper = segment.toUpperCase();
      return upper === 'AND' || upper === 'OR';
    });
  }

  /**
   * Splits a query at whitespace, keeping quoted text and its quotes intact.
   *
   * Args:
   *   query: Raw query typed by the user.
   *
   * Returns:
   *   The parts of the query, quoted spans included in the part they belong to.
   */
  private static segments(query: string): string[] {
    const segments: string[] = [];
    let inQuotes = false;
    let current = '';

    for (let index = 0; index < query.length; index++) {
      const character = query[index]!;

      if (character === '"' && query[index - 1] !== '\\') {
        inQuotes = !inQuotes;
        current += character;
        continue;
      }

      if (!inQuotes && /\s/.test(character)) {
        if (current) segments.push(current);
        current = '';
        continue;
      }

      current += character;
    }

    if (current) segments.push(current);
    return segments;
  }

  /**
   * Finds the quick predicates of a query.
   *
   * A predicate counts only where it stands alone: `subject:"is:read"` searches
   * for that text, so a predicate inside quotes or in a field value is not a
   * filter. Every standing predicate is returned, so a conjunction keeps all of
   * them instead of letting one replace another.
   *
   * Args:
   *   query: Raw query typed by the user.
   *
   * Returns:
   *   The quick predicates present, as their keys in `QUICK_FILTERS`.
   */
  private static quickPredicates(query: string): string[] {
    return this.segments(query)
      .map((segment) => segment.toLowerCase())
      .filter((segment) => Object.prototype.hasOwnProperty.call(this.QUICK_FILTERS, segment));
  }

  /**
   * Removes one predicate from a query.
   *
   * Args:
   *   query: Raw query typed by the user.
   *   predicate: Quick predicate to remove, as returned by `quickPredicates`.
   *
   * Returns:
   *   The query without that predicate.
   */
  private static dropSegment(query: string, predicate: string): string {
    return this.segments(query)
      .filter((segment) => segment.toLowerCase() !== predicate)
      .join(' ');
  }

  private static parseFilterGroup(query: string): FilterGroup | undefined {
    if (!query || !query.trim()) {
      return undefined;
    }

    const tokens = this.tokenize(query);

    // Split tokens into OR-separated segments, then each segment is AND-joined
    const orSegments: FilterCondition[][] = [[]];
    let i = 0;

    while (i < tokens.length) {
      const upper = tokens[i].toUpperCase();
      if (upper === 'OR') {
        // Start a new OR segment
        orSegments.push([]);
        i++;
        continue;
      }
      if (upper === 'AND') {
        // Explicit AND — just skip, conditions within a segment are AND-joined
        i++;
        continue;
      }

      const condition = this.parseCondition(tokens, i);
      if (condition) {
        orSegments[orSegments.length - 1].push(condition.condition);
        i = condition.nextIndex;
      } else {
        i++;
      }
    }

    // Remove empty segments
    const validSegments = orSegments.filter((s) => s.length > 0);
    if (validSegments.length === 0) {
      return undefined;
    }

    // Single segment — all conditions are AND-joined
    if (validSegments.length === 1) {
      return {
        logic: 'AND',
        conditions: validSegments[0],
      };
    }

    // Multiple OR segments — create an OR group with sub-groups
    // If each segment has exactly one condition, flatten to a single OR group
    const allSingle = validSegments.every((s) => s.length === 1);
    if (allSingle) {
      return {
        logic: 'OR',
        conditions: validSegments.map((s) => s[0]),
      };
    }

    // Mixed: OR group with AND sub-groups
    return {
      logic: 'OR',
      conditions: [],
      groups: validSegments.map((seg) => ({
        logic: 'AND' as const,
        conditions: seg,
      })),
    };
  }

  private static tokenize(query: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let inQuotes = false;
    let inField = false;

    for (let i = 0; i < query.length; i++) {
      const char = query[i];
      const nextChar = query[i + 1];

      if (char === '"' && (i === 0 || query[i - 1] !== '\\')) {
        if (inQuotes) {
          // End of quoted section
          if (inField) {
            // field:"quoted value" — keep building the token
            current += '"';
            inQuotes = false;
          } else {
            if (current.trim()) {
              tokens.push(current.trim());
              current = '';
            }
            inQuotes = false;
          }
        } else {
          // Start of quoted section
          if (inField) {
            // field:" — start quoted value within field token
            current += '"';
            inQuotes = true;
          } else {
            if (current.trim()) {
              tokens.push(current.trim());
              current = '';
            }
            inQuotes = true;
          }
        }
        continue;
      }

      if (inQuotes) {
        current += char;
        continue;
      }

      if (char === ':' && !inField && current.trim()) {
        const fieldName = current.trim().toLowerCase().replace(/^[!-]/, '');
        if (this.FIELD_PREFIXES[fieldName] || fieldName === 'after' || fieldName === 'before') {
          current += ':';
          inField = true;
          continue;
        }
      }

      if ((char === ' ' || char === '\t') && inField && current.trim()) {
        tokens.push(current.trim());
        current = '';
        inField = false;
        continue;
      }

      if (inField) {
        current += char;
        continue;
      }

      if ((char === '-' || char === '!') && !inField && current.trim() && (nextChar === ' ' || i === query.length - 1)) {
        if (current.trim()) {
          tokens.push(current.trim());
          current = '';
        }
        tokens.push('-');
        continue;
      }

      if (char === ' ' && !inField && current.trim()) {
        tokens.push(current.trim());
        current = '';
        continue;
      }

      current += char;
    }

    if (current.trim()) {
      tokens.push(current.trim());
    }

    return tokens.filter((t) => t.length > 0);
  }

  private static parseCondition(tokens: string[], startIndex: number): { condition: FilterCondition; nextIndex: number } | null {
    let i = startIndex;
    let negate = false;

    if (i < tokens.length && (tokens[i] === '-' || tokens[i] === '!')) {
      negate = true;
      i++;
    }

    if (i >= tokens.length) {
      return null;
    }

    let token = tokens[i];
    if ((token.startsWith('-') || token.startsWith('!')) && token.length > 1) {
      negate = true;
      token = token.slice(1);
    }

    const quickFilterCondition = this.QUICK_FILTER_CONDITIONS[token.toLowerCase()];
    if (quickFilterCondition) {
      return {
        condition: {
          ...quickFilterCondition,
          operator: negate ? 'notIn' : quickFilterCondition.operator,
          caseSensitive: false,
        },
        nextIndex: i + 1,
      };
    }

    const fieldMatch = token.match(/^([a-z-]+):(.+)$/i);

    if (fieldMatch) {
      const fieldName = fieldMatch[1].toLowerCase();
      const value = fieldMatch[2];

      if (fieldName === 'after' || fieldName === 'before') {
        const date = this.parseDate(value);
        if (date) {
          return {
            condition: {
              field: 'date',
              operator: fieldName === 'after' ? 'gte' : 'lte',
              value: date.toISOString(),
            },
            nextIndex: i + 1,
          };
        }
      }

      const field = this.FIELD_PREFIXES[fieldName];
      if (field) {
        let cleanValue = value;
        if (value.startsWith('has:')) {
          cleanValue = value.substring(4);
        }
        const detectedOperator = field === 'folder' ? 'equals' : this.detectOperator(field, cleanValue);
        const operator = negate ? this.negateOperator(detectedOperator) : detectedOperator;
        const condition: FilterCondition = {
          field,
          operator,
          value: this.parseValue(field, cleanValue, operator),
          caseSensitive: false,
        };

        return { condition, nextIndex: i + 1 };
      }
    }

    if (token.startsWith('"') && token.endsWith('"')) {
      const value = token.slice(1, -1);
      return {
        condition: {
          field: 'body',
          operator: negate ? 'notIn' : 'contains',
          value,
          caseSensitive: false,
        },
        nextIndex: i + 1,
      };
    }

    return {
      condition: {
        field: 'body',
        operator: negate ? 'notIn' : 'contains',
        value: token,
        caseSensitive: false,
      },
      nextIndex: i + 1,
    };
  }

  private static detectOperator(field: FilterField, value: string): FilterOperator {
    if (field === 'size') {
      if (value.startsWith('>=')) return 'gte';
      if (value.startsWith('>')) return 'gt';
      if (value.startsWith('<=')) return 'lte';
      if (value.startsWith('<')) return 'lt';
      return 'equals';
    }
    if (value.startsWith('"') && value.endsWith('"')) {
      return 'equals';
    }
    if (value.includes('*')) {
      return 'matches';
    }
    return 'contains';
  }

  private static negateOperator(operator: FilterOperator): FilterOperator {
    const negations: Record<FilterOperator, FilterOperator> = {
      equals: 'notIn',
      contains: 'notIn',
      startsWith: 'notIn',
      endsWith: 'notIn',
      matches: 'notIn',
      gt: 'lte',
      gte: 'lt',
      lt: 'gte',
      lte: 'gt',
      between: 'notIn',
      in: 'notIn',
      notIn: 'in',
    };
    return negations[operator] || operator;
  }

  private static parseValue(field: FilterField, value: string, operator: FilterOperator): string | number | string[] {
    if (value.startsWith('"') && value.endsWith('"')) {
      return value.slice(1, -1);
    }

    if (field === 'size') {
      const sizeMatch = value.match(/^([><=]+)?\s*(\d+)([kmg]?b?)?$/i);
      if (sizeMatch) {
        const num = parseInt(sizeMatch[2], 10);
        const unit = (sizeMatch[3] || '').toLowerCase();
        let multiplier = 1;
        if (unit.includes('k')) multiplier = 1024;
        else if (unit.includes('m')) multiplier = 1024 * 1024;
        else if (unit.includes('g')) multiplier = 1024 * 1024 * 1024;
        return num * multiplier;
      }
    }

    if (field === 'date') {
      const date = this.parseDate(value);
      if (date) {
        return date.toISOString();
      }
    }

    if (operator === 'in' || operator === 'notIn') {
      return value.split(',').map((v) => v.trim());
    }

    return value;
  }

  private static parseDate(value: string): Date | null {
    const trimmed = value.trim();
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (trimmed.match(/^\d{4}-\d{2}-\d{2}$/)) {
      return new Date(trimmed);
    }

    if (trimmed === 'today') {
      return today;
    }

    if (trimmed === 'yesterday') {
      const yesterday = new Date(today);
      yesterday.setDate(yesterday.getDate() - 1);
      return yesterday;
    }

    const relativeMatch = trimmed.match(/^(\d+)([dwmy])$/i);
    if (relativeMatch) {
      const amount = parseInt(relativeMatch[1], 10);
      const unit = relativeMatch[2].toLowerCase();
      const date = new Date(today);

      if (unit === 'd') {
        date.setDate(date.getDate() - amount);
      } else if (unit === 'w') {
        date.setDate(date.getDate() - amount * 7);
      } else if (unit === 'm') {
        date.setMonth(date.getMonth() - amount);
      } else if (unit === 'y') {
        date.setFullYear(date.getFullYear() - amount);
      }

      return date;
    }

    const parsed = new Date(trimmed);
    if (!isNaN(parsed.getTime())) {
      return parsed;
    }

    return null;
  }

  static buildQuery(filterGroup?: FilterGroup, quickFilter?: QuickFilterType): string {
    const parts: string[] = [];

    if (quickFilter) {
      const quickFilterKey = Object.entries(this.QUICK_FILTERS).find(([, v]) => v === quickFilter)?.[0];
      if (quickFilterKey) {
        parts.push(quickFilterKey);
      }
    }

    if (filterGroup) {
      const queryParts = this.buildQueryFromGroup(filterGroup);
      parts.push(...queryParts);
    }

    return parts.join(' ');
  }

  // Preferred prefix for each FilterField when serializing back to query string
  private static readonly FIELD_TO_PREFIX: Record<string, string> = {
    from: 'from',
    to: 'to',
    cc: 'cc',
    bcc: 'bcc',
    subject: 'subject',
    body: 'body',
    date: 'date',
    folder: 'folder',
    tags: 'tag',
    size: 'size',
    messageId: 'message-id',
    status: 'status',
    attachment: 'attachment',
    filename: 'filename',
  };

  private static buildConditionString(condition: FilterCondition): string {
    const prefix = this.FIELD_TO_PREFIX[condition.field] || condition.field;
    let value: string;

    if (Array.isArray(condition.value)) {
      value = condition.value.join(',');
    } else {
      value = String(condition.value);
    }

    if (value.includes(' ')) {
      value = `"${value}"`;
    }

    if (condition.operator === 'notIn') {
      return `-${prefix}:${value}`;
    }
    return `${prefix}:${value}`;
  }

  private static buildQueryFromGroup(group: FilterGroup): string[] {
    const parts: string[] = [];
    const joiner = group.logic === 'OR' ? ' OR ' : ' ';

    // Serialize conditions
    const conditionStrings = group.conditions.map((c) => this.buildConditionString(c));
    if (conditionStrings.length > 0) {
      parts.push(conditionStrings.join(joiner));
    }

    // Serialize sub-groups
    if (group.groups) {
      for (const subGroup of group.groups) {
        const subParts = this.buildQueryFromGroup(subGroup);
        if (subParts.length > 0) {
          const subStr = subParts.join(' ');
          // Wrap in parens if the sub-group has multiple conditions and parent is OR
          const needsParens = subGroup.conditions.length > 1 && group.logic === 'OR';
          parts.push(needsParens ? `(${subStr})` : subStr);
        }
      }
    }

    return [parts.join(joiner)].filter((s) => s.length > 0);
  }
}
