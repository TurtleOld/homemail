import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { readStorage, writeStorage } from '@/lib/storage';
import { getAccountSettings, setAccountSettings } from '@/lib/settings-store';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { labelKeyword, loadLabels, loadLabelsReadOnly } from '@/lib/label-store';
import {
  ensureLegacyMessageLabelsMigrated,
  isNotFoundError,
} from '@/lib/label-migration';
import { loadRules, saveRules } from '@/lib/filter-rules-store';
import { loadFilters, saveFilters } from '@/lib/filters-store';
import type { AutoSortRule, EmailSubscription, Label, SavedFilter } from '@/lib/types';
import { storedAutoSortRuleSchema } from '@/lib/auto-sort-rule-schema';
import { strToU8, zipSync } from 'fflate';
import { z } from 'zod';
import { logger } from '@/lib/logger';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import { readBodyBytesWithLimit } from '@/lib/request-body';
import { isLabelKeyword, labelKeywordFor, uniqueLabelKeyword } from '@/lib/label-keywords';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';
import type { MessageKeywordChanges } from '@/providers/mail-provider';
import {
  BackupFileCountExceededError,
  BackupLimitExceededError,
  MAX_ARCHIVE_FILES,
  MAX_BACKUP_SIZE_BYTES,
  MAX_SINGLE_FILE_BYTES,
  MAX_UNCOMPRESSED_BYTES,
  extractZipEntriesLimited,
} from '@/lib/backup-archive';

const MAX_BACKUP_REQUEST_BYTES = MAX_BACKUP_SIZE_BYTES + 1024 * 1024;
const MAX_BACKUP_COLLECTION_ITEMS = 10_000;
const MAX_BACKUP_LABELS = 500;
const MAX_BACKUP_MESSAGE_LABELS = 100_000;
const MAX_BACKUP_LABEL_IDS_PER_MESSAGE = 500;
const MAX_BACKUP_SETTINGS_KEYS = 1_000;
const MAX_RESTORE_LABEL_KEYWORDS = 1_000;

/**
 * Indexes restore keywords by their case-insensitive identity.
 *
 * The first spelling wins so a restore can keep using the keyword already
 * present in the mailbox, even on servers that match case exactly.
 *
 * Args:
 *   keywordGroups: Keyword lists from previous metadata and restored labels.
 *
 * Returns:
 *   The original keyword for each lowercase keyword.
 */
function collectManagedLabelKeywords(...keywordGroups: (readonly string[])[]): Map<string, string> {
  const managed = new Map<string, string>();
  for (const keywords of keywordGroups) {
    for (const keyword of keywords) {
      const normalized = keyword.toLowerCase();
      if (!managed.has(normalized)) managed.set(normalized, keyword);
    }
  }
  return managed;
}

// ─── Zod schemas for each backup slot ────────────────────────────────────────

const ContactSchema = z.object({
  id: z.string().max(256),
  name: z.string().max(512).optional(),
  email: z.string().email().optional(),
  phone: z.string().max(64).optional(),
  notes: z.string().max(4096).optional(),
}).passthrough();

const LabelSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(100),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
  keyword: z
    .string()
    .max(255)
    .refine(isLabelKeyword, { message: 'Invalid label keyword' })
    .optional(),
  createdAt: z.union([z.string(), z.date()]).optional(),
  updatedAt: z.union([z.string(), z.date()]).optional(),
  deleting: z.literal(false).optional(),
});

const SettingsSchema = z
  .record(z.string(), z.unknown())
  .refine((value) => Object.keys(value).length <= MAX_BACKUP_SETTINGS_KEYS, {
    message: 'Settings contain too many entries',
  })
  .nullable();

const EmailTemplateSchema = z.object({
  id: z.string().max(256),
  name: z.string().max(512),
  subject: z.string().max(1024).optional(),
  body: z.string().max(102400).optional(),
}).passthrough();

const MessageLabelsSchema = z
  .record(
    z.string(),
    z.array(z.string().max(256)).max(MAX_BACKUP_LABEL_IDS_PER_MESSAGE)
  )
  .refine((value) => Object.keys(value).length <= MAX_BACKUP_MESSAGE_LABELS, {
    message: 'Too many message label entries',
  });

const ContactGroupSchema = z.object({
  id: z.string().max(256),
  name: z.string().max(512),
}).passthrough();

const SavedFilterSchema = z
  .object({
    id: z.string().min(1).max(256),
    name: z.string().max(256),
    query: z.string().max(4096),
  })
  .passthrough();

const SubscriptionSchema = z
  .object({
    id: z.string().min(1).max(256),
    senderEmail: z.string().email().optional(),
  })
  .passthrough();

const HotkeySchema = z
  .object({
    id: z.string().min(1).max(256),
    action: z.string().max(256),
    keys: z.string().max(256),
    enabled: z.boolean(),
  })
  .passthrough();

const BackupMetadataSchema = z.object({
  accountId: z.string().min(1).max(256),
  backupDate: z.string(),
  version: z.string().max(16),
});

// ─── Restore slot descriptor ──────────────────────────────────────────────────

interface RestoreSlot<T> {
  filename: string;
  schema: z.ZodType<T>;
  restore: (accountId: string, value: T, previousLabelKeywords: readonly string[]) => Promise<void>;
}

const RESTORE_SLOTS: RestoreSlot<any>[] = [
  { filename: 'contacts.json',       schema: z.array(ContactSchema).max(MAX_BACKUP_COLLECTION_ITEMS),       restore: (id, value) => writeStorage(`contacts:${id}`, value) },
  {
    filename: 'labels.json',
    schema: z.array(LabelSchema).max(MAX_BACKUP_LABELS),
    restore: async (id, labels: Label[], previousLabelKeywords) => {
      const previous = collectManagedLabelKeywords(previousLabelKeywords);
      await writeStorage(`labels:${id}`, labels.map((label) => {
        const keyword = previous.get(labelKeyword(label).toLowerCase());
        return keyword === undefined ? label : { ...label, keyword };
      }));
    },
  },
  {
    filename: 'messageLabels.json',
    schema: MessageLabelsSchema,
    restore: async (id, value: Record<string, string[]>, previousLabelKeywords) => {
      const labels = await loadLabels(id);
      const labelsById = new Map(labels.map((label) => [label.id, label]));
      const provider = getMailProviderForAccount(id);

      const desiredByKeyword = new Map<string, Set<string>>();
      for (const [messageId, labelIds] of Object.entries(value)) {
        for (const labelId of labelIds) {
          const label = labelsById.get(labelId);
          if (!label) continue;
          const keyword = labelKeyword(label).toLowerCase();
          const desiredIds = desiredByKeyword.get(keyword) ?? new Set<string>();
          desiredIds.add(messageId);
          desiredByKeyword.set(keyword, desiredIds);
        }
      }

      const deltas = new Map<string, { add: Set<string>; remove: Set<string> }>();
      const deltaFor = (messageId: string) => {
        let delta = deltas.get(messageId);
        if (!delta) {
          delta = { add: new Set<string>(), remove: new Set<string>() };
          deltas.set(messageId, delta);
        }
        return delta;
      };

      const managedKeywords = collectManagedLabelKeywords(previousLabelKeywords, labels.map(labelKeyword));
      if (managedKeywords.size > MAX_RESTORE_LABEL_KEYWORDS) {
        throw new Error('Too many label keywords to reconcile during restore');
      }
      for (const [normalized, keyword] of managedKeywords) {
        const currentIds = new Set(await provider.getMessageIdsByKeyword(id, keyword));
        const desiredIds = desiredByKeyword.get(normalized);

        for (const messageId of currentIds) {
          if (!desiredIds?.has(messageId)) {
            deltaFor(messageId).remove.add(keyword);
          }
        }
        for (const messageId of desiredIds ?? []) {
          if (!currentIds.has(messageId)) {
            deltaFor(messageId).add.add(keyword);
          }
        }
      }

      const batchUpdates: Record<string, MessageKeywordChanges> = {};
      for (const [messageId, delta] of deltas) {
        const add = [...delta.add];
        const remove = [...delta.remove];
        if (add.length === 0 && remove.length === 0) {
          continue;
        }
        batchUpdates[messageId] = { add, remove };
      }

      if (Object.keys(batchUpdates).length === 0) {
        return;
      }

      if (typeof provider.updateMessagesKeywords === 'function') {
        try {
          await provider.updateMessagesKeywords(id, batchUpdates);
          return;
        } catch (error) {
          if (oauthReauthorizationResponse(error)) {
            throw error;
          }
          const notUpdated = (error as { notUpdated?: unknown } | null)?.notUpdated;
          const rejections =
            notUpdated && typeof notUpdated === 'object' && !Array.isArray(notUpdated)
              ? (notUpdated as Record<string, unknown>)
              : null;
          if (rejections) {
            const hasRealFailure = Object.values(rejections).some(
              (entry) =>
                !(entry && typeof entry === 'object' && (entry as { type?: unknown }).type === 'notFound')
            );
            if (hasRealFailure) {
              throw error;
            }
            return;
          }
          for (const [messageId, changes] of Object.entries(batchUpdates)) {
            try {
              await provider.updateMessageKeywords(id, messageId, changes);
            } catch (retryError) {
              if (oauthReauthorizationResponse(retryError)) {
                throw retryError;
              }
              if (isNotFoundError(retryError, messageId)) continue;
              throw retryError;
            }
          }
          return;
        }
      }

      for (const [messageId, changes] of Object.entries(batchUpdates)) {
        try {
          await provider.updateMessageKeywords(id, messageId, changes);
        } catch (error) {
          if (isNotFoundError(error, messageId)) {
            continue;
          }
          throw error;
        }
      }
    },
  },
  {
    filename: 'settings.json',
    schema: SettingsSchema,
    restore: async (id, value) => {
      // Older archives stored null when the separate settings slot was empty; keep current settings.
      if (value) await setAccountSettings(id, value);
    },
  },
  { filename: 'emailTemplates.json', schema: z.array(EmailTemplateSchema).max(MAX_BACKUP_COLLECTION_ITEMS), restore: (id, value) => writeStorage(`emailTemplates:${id}`, value) },
  { filename: 'contactGroups.json',  schema: z.array(ContactGroupSchema).max(MAX_BACKUP_COLLECTION_ITEMS),  restore: (id, value) => writeStorage(`contactGroups:${id}`, value) },
  { filename: 'autoSortRules.json',  schema: z.array(storedAutoSortRuleSchema).max(MAX_BACKUP_COLLECTION_ITEMS), restore: (id, value) => saveRules(id, value as AutoSortRule[]) },
  { filename: 'savedFilters.json',   schema: z.array(SavedFilterSchema).max(MAX_BACKUP_COLLECTION_ITEMS),   restore: (id, value) => saveFilters(id, value as SavedFilter[]) },
  { filename: 'subscriptions.json',  schema: z.array(SubscriptionSchema).max(MAX_BACKUP_COLLECTION_ITEMS),  restore: (id, value) => writeStorage(`subscriptions:${id}`, value as EmailSubscription[]) },
  {
    filename: 'hotkeys.json',
    schema: z.array(HotkeySchema).max(MAX_BACKUP_COLLECTION_ITEMS).nullable(),
    restore: async (id, value) => {
      if (value !== null) await writeStorage(`hotkeys:${id}`, value);
    },
  },
];

// ─── GET: create backup ───────────────────────────────────────────────────────

export async function GET(request?: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const clientIp = request ? getClientIp(request) : 'unknown';
  const rateLimit = checkRateLimit(`${session.accountId}:${clientIp}`, 'backup', request, clientIp);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many requests', resetAt: rateLimit.resetAt },
      { status: 429 }
    );
  }

  try {
    const contacts      = await readStorage<unknown[]>(`contacts:${session.accountId}`, []);
    const labels        = await loadLabels(session.accountId);
    const provider      = getMailProviderForAccount(session.accountId);
    await ensureLegacyMessageLabelsMigrated(session.accountId, provider);
    const messageLabels: Record<string, string[]> = {};
    for (const label of labels) {
      const keyword = labelKeyword(label);
      const ids = await provider.getMessageIdsByKeyword(session.accountId, keyword);
      for (const messageId of ids) {
        const assigned = messageLabels[messageId] ?? [];
        if (!assigned.includes(label.id)) {
          assigned.push(label.id);
        }
        messageLabels[messageId] = assigned;
      }
    }
    const settings      = await getAccountSettings(session.accountId);
    const emailTemplates = await readStorage<unknown[]>(`emailTemplates:${session.accountId}`, []);
    const contactGroups = await readStorage<unknown[]>(`contactGroups:${session.accountId}`, []);
    const autoSortRules = await loadRules(session.accountId);
    const savedFilters  = await loadFilters(session.accountId);
    const subscriptions = await readStorage<unknown[]>(`subscriptions:${session.accountId}`, []);
    const hotkeys       = await readStorage<unknown>(`hotkeys:${session.accountId}`, undefined);

    const files: Record<string, Uint8Array> = {
      'contacts.json':       strToU8(JSON.stringify(contacts, null, 2)),
      'labels.json':         strToU8(JSON.stringify(labels, null, 2)),
      'messageLabels.json':  strToU8(JSON.stringify(messageLabels, null, 2)),
      'settings.json':       strToU8(JSON.stringify(settings, null, 2)),
      'emailTemplates.json': strToU8(JSON.stringify(emailTemplates, null, 2)),
      'contactGroups.json':  strToU8(JSON.stringify(contactGroups, null, 2)),
      'autoSortRules.json':  strToU8(JSON.stringify(autoSortRules, null, 2)),
      'savedFilters.json':   strToU8(JSON.stringify(savedFilters, null, 2)),
      'subscriptions.json':  strToU8(JSON.stringify(subscriptions, null, 2)),
      'backup-metadata.json': strToU8(JSON.stringify({
        accountId: session.accountId,
        backupDate: new Date().toISOString(),
        version: '1.0',
      }, null, 2)),
    };
    if (hotkeys !== undefined) {
      files['hotkeys.json'] = strToU8(JSON.stringify(hotkeys, null, 2));
    }
    const zipBuffer = zipSync(files);
    const filename = `backup_${Date.now()}.zip`;

    return new NextResponse(new Uint8Array(zipBuffer), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    logger.error('[Backup] Error creating backup', { error: String(error) });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// ─── POST: restore backup ─────────────────────────────────────────────────────

export async function POST(request: NextRequest) {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const clientIp = getClientIp(request);
  const rateLimit = checkRateLimit(
    `${session.accountId}:${clientIp}`,
    'backup',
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
    const declaredLength = Number(request.headers.get('content-length') ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BACKUP_REQUEST_BYTES) {
      logger.warn('[Restore] Upload exceeds size limit', {
        size: declaredLength,
        accountId: session.accountId,
      });
      return NextResponse.json({ error: 'Backup file too large' }, { status: 413 });
    }

    let formData: FormData;
    if (request.body) {
      const rawBody = await readBodyBytesWithLimit(request, MAX_BACKUP_REQUEST_BYTES);
      if (rawBody === null) {
        logger.warn('[Restore] Upload exceeds size limit', { accountId: session.accountId });
        return NextResponse.json({ error: 'Backup file too large' }, { status: 413 });
      }
      const headers = new Headers(request.headers);
      headers.delete('content-length');
      formData = await new Request(request.url, {
        method: 'POST',
        headers,
        body: rawBody,
      }).formData();
    } else {
      formData = await request.formData();
    }
    const file = formData.get('file') as File | null;

    if (!file) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 });
    }

    // ── Size guard (compressed) ──────────────────────────────────────────────
    if (file.size > MAX_BACKUP_SIZE_BYTES) {
      logger.warn('[Restore] Upload exceeds size limit', { size: file.size, accountId: session.accountId });
      return NextResponse.json({ error: 'Backup file too large' }, { status: 413 });
    }

    const archive = new Uint8Array(await file.arrayBuffer());
    const wantedNames = new Set([
      'backup-metadata.json',
      ...RESTORE_SLOTS.map((slot) => slot.filename),
    ]);
    const entries = await extractZipEntriesLimited(archive, wantedNames, {
      maxFiles: MAX_ARCHIVE_FILES,
      maxEntryBytes: MAX_SINGLE_FILE_BYTES,
      maxTotalBytes: MAX_UNCOMPRESSED_BYTES,
    });

    // ── Validate metadata and accountId binding ─────────────────────────────
    const metaBytes = entries.get('backup-metadata.json');
    if (!metaBytes) {
      return NextResponse.json({ error: 'Backup is missing metadata' }, { status: 400 });
    }
    const metaContent = metaBytes.toString('utf8');
    let metadata: z.infer<typeof BackupMetadataSchema>;
    try {
      metadata = BackupMetadataSchema.parse(JSON.parse(metaContent));
    } catch {
      logger.warn('[Restore] Invalid backup metadata', { accountId: session.accountId });
      return NextResponse.json({ error: 'Invalid backup metadata' }, { status: 400 });
    }

    if (metadata.accountId !== session.accountId) {
      logger.warn('[Restore] Backup accountId mismatch', {
        backupAccountId: metadata.accountId,
        sessionAccountId: session.accountId,
      });
      return NextResponse.json({ error: 'Backup belongs to a different account' }, { status: 403 });
    }

    // ── Restore each slot with Zod validation ────────────────────────────────
    // Reads and validates every slot before the first write, so a zip bomb
    // rejected half-way cannot leave the account with partially restored data.
    const pendingWrites: Array<{
      filename: string;
      restore: (previousLabelKeywords: readonly string[]) => Promise<void>;
    }> = [];
    const errors: string[] = [];
    let labelsRejected = false;
    let restoredLabelKeywords: string[] = [];

    for (const slot of RESTORE_SLOTS) {
      const content = entries.get(slot.filename);
      if (!content) continue;

      try {
        let validated = slot.schema.parse(JSON.parse(content.toString('utf8')));
        if (slot.filename === 'labels.json') {
          const taken = new Set<string>();
          validated = (validated as Label[]).map((label) => {
            const existingKeyword = typeof label.keyword === 'string' ? label.keyword : '';
            const keyword =
              isLabelKeyword(existingKeyword) && !taken.has(existingKeyword.toLowerCase())
                ? existingKeyword
                : uniqueLabelKeyword(labelKeywordFor(label.name, label.id), taken);
            taken.add(keyword.toLowerCase());
            return { ...label, keyword };
          });
          restoredLabelKeywords = [...taken];
        }
        pendingWrites.push({
          filename: slot.filename,
          restore: (previousLabelKeywords) =>
            slot.restore(session.accountId, validated, previousLabelKeywords),
        });
      } catch (err) {
        if (slot.filename === 'labels.json') {
          labelsRejected = true;
        }
        // Log detail server-side, return generic message to client.
        logger.error('[Restore] Failed to restore slot', {
          filename: slot.filename,
          accountId: session.accountId,
          error: String(err),
        });
        errors.push(`Failed to restore ${slot.filename}`);
      }
    }

    if (labelsRejected) {
      const messageLabelsIndex = pendingWrites.findIndex(
        (write) => write.filename === 'messageLabels.json'
      );
      if (messageLabelsIndex !== -1) {
        pendingWrites.splice(messageLabelsIndex, 1);
      }
    }

    let previousLabelKeywords: string[] = [];
    if (pendingWrites.some((write) => write.filename === 'messageLabels.json')) {
      try {
        previousLabelKeywords = (await loadLabelsReadOnly(session.accountId)).map(labelKeyword);
        if (
          collectManagedLabelKeywords(previousLabelKeywords, restoredLabelKeywords).size >
          MAX_RESTORE_LABEL_KEYWORDS
        ) {
          logger.error('[Restore] Too many label keywords to reconcile during restore', {
            accountId: session.accountId,
          });
          return NextResponse.json(
            {
              error: 'Failed to apply message labels to JMAP',
              errors: ['Failed to restore messageLabels.json'],
            },
            { status: 502 },
          );
        }
        const provider = getMailProviderForAccount(session.accountId);
        await ensureLegacyMessageLabelsMigrated(session.accountId, provider);
      } catch (error) {
        const reauthorization = oauthReauthorizationResponse(error);
        if (reauthorization) {
          return reauthorization;
        }
        logger.error('[Restore] Failed to prepare label restore', {
          accountId: session.accountId,
          error: String(error),
        });
        return NextResponse.json({ error: 'Failed to prepare message labels for restore' }, { status: 502 });
      }
    }

    let restoredCount = 0;
    let messageLabelsError = false;
    for (const write of pendingWrites) {
      try {
        await write.restore(previousLabelKeywords);
        restoredCount++;
      } catch (err) {
        const reauthorization = oauthReauthorizationResponse(err);
        if (reauthorization) {
          return reauthorization;
        }
        logger.error('[Restore] Failed to restore slot', {
          filename: write.filename,
          accountId: session.accountId,
          error: String(err),
        });
        errors.push(`Failed to restore ${write.filename}`);
        if (write.filename === 'messageLabels.json') {
          messageLabelsError = true;
        }
      }
    }

    if (messageLabelsError) {
      return NextResponse.json(
        { error: 'Failed to apply message labels to JMAP', errors },
        { status: 502 },
      );
    }

    return NextResponse.json({
      success: true,
      restored: restoredCount,
      ...(errors.length > 0 && { errors }),
    });
  } catch (error) {
    const reauthorization = oauthReauthorizationResponse(error);
    if (reauthorization) {
      return reauthorization;
    }
    if (error instanceof BackupFileCountExceededError) {
      logger.warn('[Restore] Archive contains too many files', { accountId: session.accountId });
      return NextResponse.json({ error: 'Backup archive contains too many files' }, { status: 400 });
    }
    if (error instanceof BackupLimitExceededError) {
      logger.warn('[Restore] Zip bomb guard triggered', { accountId: session.accountId });
      return NextResponse.json({ error: 'Backup archive is too large when decompressed' }, { status: 400 });
    }

    logger.error('[Restore] Unexpected error', { accountId: session.accountId, error: String(error) });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
