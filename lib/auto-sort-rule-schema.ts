import { z } from 'zod';
import type { FilterGroup } from '@/lib/types';

export const filterConditionSchema = z.object({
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
    'messageId',
    'status',
    'attachment',
    'filename',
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
    z.string(),
    z.number(),
    z.array(z.string()),
    z.object({ from: z.string(), to: z.string() }),
  ]),
  caseSensitive: z.boolean().optional(),
});

export const filterGroupSchema: z.ZodType<FilterGroup> = z.lazy(() =>
  z.object({
    logic: z.enum(['AND', 'OR']),
    conditions: z.array(filterConditionSchema),
    groups: z.array(filterGroupSchema).optional(),
  }),
);

export const ruleActionSchema = z.object({
  type: z.enum([
    'move',
    'moveToFolder',
    'label',
    'markRead',
    'markImportant',
    'delete',
    'forward',
    'autoReply',
    'autoArchive',
    'autoDelete',
  ]),
  folderId: z.string().optional(),
  payload: z
    .object({
      folderId: z.string().optional(),
      labelIds: z.array(z.string()).optional(),
      email: z.string().optional(),
      templateId: z.string().optional(),
      days: z.number().optional(),
    })
    .optional(),
});

export const autoSortRuleSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1).max(100),
  enabled: z.boolean(),
  conditions: filterGroupSchema,
  actions: z.array(ruleActionSchema),
  applyToExisting: z.boolean().optional(),
});

/** Stored or exported rule, which carries persistence metadata in addition to
 * the fields the rule editor submits. */
export const storedAutoSortRuleSchema = autoSortRuleSchema
  .extend({
    id: z.string().min(1).max(256),
    priority: z.number().optional(),
    createdAt: z.unknown().optional(),
    updatedAt: z.unknown().optional(),
  })
  .passthrough();
