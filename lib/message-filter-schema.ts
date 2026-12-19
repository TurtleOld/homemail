/**
 * Wire validation for the `messageFilter` query parameter of mail listings.
 *
 * The filter arrives as a JSON string from the client and is forwarded to the
 * mail server, so its shape, values and nesting depth are bounded here.
 */

import { z } from 'zod';
import type { FilterGroup, MessageFilter } from './types';

/** Maximum nesting depth of filter groups accepted from a client. */
export const MAX_MESSAGE_FILTER_DEPTH = 5;

const MAX_FILTER_CONDITIONS = 100;
const MAX_FILTER_GROUPS = 20;
const MAX_FILTER_VALUE_LENGTH = 4096;
const MAX_FILTER_VALUES = 100;
// JMAP's strict date comparisons can shift the bound by one second.
const MAX_FILTER_DATE_MS = 8.64e15 - 1000;

const TEXT_OPERATORS = new Set([
  'contains',
  'equals',
  'startsWith',
  'endsWith',
  'matches',
  'notIn',
]);
const DATE_OPERATORS = new Set(['gte', 'gt', 'lt', 'lte']);
const SIZE_OPERATORS = new Set(['gte', 'gt', 'lt', 'lte', 'equals', 'between']);
const STATUS_VALUES = new Set(['unread', 'read', 'starred', 'important']);

const baseFilterConditionSchema = z.object({
  field: z.enum([
    'from',
    'to',
    'cc',
    'bcc',
    'subject',
    'body',
    'date',
    'folder',
    'tags',
    'size',
    'status',
    'attachment',
  ]),
  operator: z.enum([
    'equals',
    'contains',
    'startsWith',
    'endsWith',
    'matches',
    'gt',
    'gte',
    'lt',
    'lte',
    'between',
    'in',
    'notIn',
  ]),
  value: z.union([
    z.string().max(MAX_FILTER_VALUE_LENGTH),
    z.number(),
    z.array(z.string().max(MAX_FILTER_VALUE_LENGTH)).max(MAX_FILTER_VALUES),
    z.object({
      from: z.string().max(MAX_FILTER_VALUE_LENGTH),
      to: z.string().max(MAX_FILTER_VALUE_LENGTH),
    }),
  ]),
  caseSensitive: z.boolean().optional(),
});

type ConditionValue = z.infer<typeof baseFilterConditionSchema>['value'];

/**
 * Checks that a date condition can be converted and shifted for JMAP.
 *
 * Args:
 *   value: Condition value sent by the client.
 *
 * Returns:
 *   True for a calendar-valid date at least one second inside the Date range.
 */
function isValidDateValue(value: ConditionValue): boolean {
  if (typeof value !== 'number' && typeof value !== 'string') return false;
  const date = typeof value === 'string' ? value.trim() : value;
  const timestamp = new Date(date).getTime();
  if (!Number.isFinite(timestamp) || Math.abs(timestamp) > MAX_FILTER_DATE_MS) return false;
  if (typeof date === 'number') return true;

  const dateParts = date.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
  if (!dateParts) return true;
  const year = Number(dateParts[1]);
  const month = Number(dateParts[2]);
  const day = Number(dateParts[3]);
  const normalized = new Date(Date.UTC(year, month - 1, day));
  return (
    normalized.getUTCFullYear() === year &&
    normalized.getUTCMonth() === month - 1 &&
    normalized.getUTCDate() === day
  );
}

/**
 * Tells whether a size condition value is a valid byte count.
 *
 * Args:
 *   value: Condition value or one bound of a between condition.
 *
 * Returns:
 *   True for a non-negative integer number or digit-only string.
 */
function isValidSizeValue(value: unknown): boolean {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) && Number.isSafeInteger(Number(trimmed));
}

/**
 * Checks that a condition field, operator and value are combinable.
 *
 * The converter drops unsupported combinations silently, so rejecting them at
 * the request boundary keeps an ignored condition from turning into a 200.
 *
 * Args:
 *   field: Field the condition filters on.
 *   operator: Comparison operator.
 *   value: Value compared by the condition.
 *
 * Returns:
 *   An error message for an unsupported combination, or null when valid.
 */
function conditionError(
  field: z.infer<typeof baseFilterConditionSchema>['field'],
  operator: z.infer<typeof baseFilterConditionSchema>['operator'],
  value: ConditionValue
): string | null {
  switch (field) {
    case 'from':
    case 'to':
    case 'cc':
    case 'bcc':
    case 'subject':
    case 'body':
      if (!TEXT_OPERATORS.has(operator)) {
        return `Unsupported operator for ${field}`;
      }
      const texts =
        typeof value === 'string'
          ? [value]
          : Array.isArray(value) && value.every((entry) => typeof entry === 'string')
            ? value
            : null;
      if (!texts || texts.length === 0 || texts.some((entry) => entry.trim().length === 0)) {
        return `${field} requires a non-empty text value`;
      }
      if (operator === 'matches' && texts.join('').replace(/[*?]+/g, '').length === 0) {
        return 'matches requires text besides wildcards';
      }
      return null;
    case 'date':
      if (!DATE_OPERATORS.has(operator)) {
        return 'Unsupported operator for date';
      }
      if (!isValidDateValue(value)) {
        return 'date requires a valid date';
      }
      return null;
    case 'size':
      if (!SIZE_OPERATORS.has(operator)) {
        return 'Unsupported operator for size';
      }
      if (operator === 'between') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          return 'size between requires from and to bounds';
        }
        const range = value as { from?: unknown; to?: unknown };
        if (!isValidSizeValue(range.from) || !isValidSizeValue(range.to)) {
          return 'size between requires non-negative integer bounds';
        }
        return null;
      }
      if (!isValidSizeValue(value)) {
        return 'size requires a non-negative integer value';
      }
      return null;
    case 'status': {
      if (operator !== 'equals' && operator !== 'notIn') {
        return 'Unsupported operator for status';
      }
      const statusValue =
        typeof value === 'string'
          ? value
          : Array.isArray(value) && value.length === 1 && typeof value[0] === 'string'
            ? value[0]
            : null;
      if (!statusValue || !STATUS_VALUES.has(statusValue)) {
        return 'status requires unread, read, starred or important';
      }
      return null;
    }
    case 'attachment':
      if (operator !== 'equals' && operator !== 'notIn') {
        return 'Unsupported operator for attachment';
      }
      if (value !== 'true') {
        return 'attachment requires the value true';
      }
      return null;
    case 'folder':
      if (operator !== 'equals' && operator !== 'notIn') {
        return 'Unsupported operator for folder';
      }
      if (operator === 'equals') {
        return typeof value === 'string' && value.trim().length > 0
          ? null
          : 'folder equals requires a folder id';
      }
      if (
        (typeof value === 'string' && value.trim().length > 0) ||
        (Array.isArray(value) &&
          value.length > 0 &&
          value.every((entry) => typeof entry === 'string' && entry.trim().length > 0))
      ) {
        return null;
      }
      return 'folder notIn requires non-empty folder ids';
    case 'tags':
      if (!['equals', 'contains', 'in', 'notIn'].includes(operator)) {
        return 'Unsupported operator for tags';
      }
      if (
        (typeof value === 'string' && value.trim().length > 0) ||
        (Array.isArray(value) &&
          value.length > 0 &&
          value.every((entry) => typeof entry === 'string' && entry.trim().length > 0))
      ) {
        return null;
      }
      return 'tags requires non-empty tag values';
  }
}

const filterConditionSchema = baseFilterConditionSchema.superRefine((condition, context) => {
  const message = conditionError(condition.field, condition.operator, condition.value);
  if (message) {
    context.addIssue({ code: 'custom', message });
  }
});

/**
 * Builds the filter group schema for one remaining nesting depth.
 *
 * Args:
 *   depth: How many nested `groups` levels are still accepted.
 *
 * Returns:
 *   The schema for a filter group at that depth.
 */
function filterGroupSchema(depth: number): z.ZodType<FilterGroup> {
  return z.lazy(() =>
    z.object({
      logic: z.enum(['AND', 'OR']),
      conditions: z.array(filterConditionSchema).max(MAX_FILTER_CONDITIONS),
      groups:
        depth <= 0
          ? z.never().optional()
          : z.array(filterGroupSchema(depth - 1)).max(MAX_FILTER_GROUPS).optional(),
    })
  );
}

const securityFilterSchema = z
  .object({
    spf: z.string().min(1).max(64).optional(),
    dkim: z.string().min(1).max(64).optional(),
    dmarc: z.string().min(1).max(64).optional(),
    dangerousAttachments: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.spf !== undefined ||
      value.dkim !== undefined ||
      value.dmarc !== undefined ||
      value.dangerousAttachments !== undefined,
    { message: 'securityFilter must contain a condition' }
  );

/** Validated shape of the `messageFilter` listing parameter. */
export const messageFilterSchema: z.ZodType<MessageFilter> = z
  .object({
    filterGroup: filterGroupSchema(MAX_MESSAGE_FILTER_DEPTH).optional(),
    quickFilter: z.enum(['unread', 'read', 'starred', 'important', 'hasAttachments']).optional(),
    securityFilter: securityFilterSchema.optional(),
  })
  .refine(
    (value) =>
      value.filterGroup !== undefined ||
      value.quickFilter !== undefined ||
      value.securityFilter !== undefined,
    { message: 'messageFilter must contain a filter' }
  );
