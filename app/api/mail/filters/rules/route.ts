import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/session';
import type { AutoSortRule, FilterGroup } from '@/lib/types';
import { addJob } from '@/lib/filter-job-queue';
import { syncRulesToSieve } from '@/lib/sync-rules-to-sieve';
import { loadRules, updateRules } from '@/lib/filter-rules-store';

function triggerSieveSync(accountId: string): void {
  // Fire-and-forget: call syncRulesToSieve directly (no HTTP round-trip needed).
  syncRulesToSieve(accountId).catch((err) => {
    console.error('[filter-rules] Background Sieve sync failed:', err);
  });
}

const filterConditionSchema = z.object({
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

const filterGroupSchema: z.ZodType<FilterGroup> = z.lazy(() =>
  z.object({
    logic: z.enum(['AND', 'OR']),
    conditions: z.array(filterConditionSchema),
    groups: z.array(filterGroupSchema).optional(),
  })
);

const ruleActionSchema = z.object({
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

const autoSortRuleSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1).max(100),
  enabled: z.boolean(),
  conditions: filterGroupSchema,
  actions: z.array(ruleActionSchema),
  applyToExisting: z.boolean().optional(),
});

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const rules = await loadRules(session.accountId);
    return NextResponse.json(rules);
  } catch (error) {
    console.error('[filter-rules] Error loading rules:', error);
    return NextResponse.json({ error: 'Failed to load rules' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const data = autoSortRuleSchema.parse(body);

    const rule = await updateRules<AutoSortRule>(session.accountId, (rules) => {
      const now = new Date();

      if (data.id) {
        const index = rules.findIndex((r) => r.id === data.id);
        if (index === -1) {
          return null;
        }

        const existing = rules[index];
        const updated: AutoSortRule = {
          ...existing,
          name: data.name,
          enabled: data.enabled,
          conditions: data.conditions,
          actions: data.actions,
          applyToExisting: data.applyToExisting ?? existing.applyToExisting,
          updatedAt: now,
        };
        rules[index] = updated;
        return { rules, result: updated };
      }

      const created: AutoSortRule = {
        id: `rule_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`,
        name: data.name,
        enabled: data.enabled,
        conditions: data.conditions,
        actions: data.actions,
        priority: 0,
        applyToExisting: data.applyToExisting ?? false,
        createdAt: now,
        updatedAt: now,
      };
      rules.push(created);
      return { rules, result: created };
    });

    if (!rule) {
      return NextResponse.json({ error: 'Rule not found' }, { status: 404 });
    }

    // If applyToExisting is true, queue a background job to apply this rule to existing emails
    if (rule.applyToExisting && rule.enabled) {
      try {
        const job = await addJob(session.accountId, rule.id);
        console.log(`[filter-rules] Queued background job ${job.id} to apply rule ${rule.id} to existing emails`);
      } catch (error) {
        console.error('[filter-rules] Failed to queue background job:', error);
        // Don't fail the rule save if job queueing fails
      }
    }

    // Sync updated rules to Sieve script on the mail server (fire-and-forget)
    triggerSieveSync(session.accountId);

    return NextResponse.json(rule);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid rule data', details: error.issues }, { status: 400 });
    }
    console.error('[filter-rules] Error saving rule:', error);
    return NextResponse.json({ error: 'Failed to save rule' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const session = await getSession();

    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const searchParams = request.nextUrl.searchParams;
    const ruleId = searchParams.get('id');

    if (!ruleId) {
      return NextResponse.json({ error: 'Rule ID required' }, { status: 400 });
    }

    const removed = await updateRules<boolean>(session.accountId, (rules) => {
      const remaining = rules.filter((r) => r.id !== ruleId);
      if (remaining.length === rules.length) {
        return null;
      }

      return { rules: remaining, result: true };
    });

    if (!removed) {
      return NextResponse.json({ error: 'Rule not found' }, { status: 404 });
    }

    // Sync updated rules to Sieve script on the mail server (fire-and-forget)
    triggerSieveSync(session.accountId);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('[filter-rules] Error deleting rule:', error);
    return NextResponse.json({ error: 'Failed to delete rule' }, { status: 500 });
  }
}