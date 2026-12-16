import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { readStorage, writeStorage } from '@/lib/storage';
import { getAccountSettings, setAccountSettings } from '@/lib/settings-store';
import { loadRules, saveRules } from '@/lib/filter-rules-store';
import { loadFilters, saveFilters } from '@/lib/filters-store';
import type { AutoSortRule, EmailSubscription, SavedFilter } from '@/lib/types';
import { storedAutoSortRuleSchema } from '@/lib/auto-sort-rule-schema';
import { strToU8, zipSync } from 'fflate';
import { z } from 'zod';
import { logger } from '@/lib/logger';
import { checkRateLimit } from '@/lib/rate-limit';
import { getClientIp } from '@/lib/client-ip';
import {
  BackupFileCountExceededError,
  BackupLimitExceededError,
  MAX_ARCHIVE_FILES,
  MAX_BACKUP_SIZE_BYTES,
  MAX_SINGLE_FILE_BYTES,
  MAX_UNCOMPRESSED_BYTES,
  extractZipEntriesLimited,
} from '@/lib/backup-archive';

// ─── Zod schemas for each backup slot ────────────────────────────────────────

const ContactSchema = z.object({
  id: z.string().max(256),
  name: z.string().max(512).optional(),
  email: z.string().email().optional(),
  phone: z.string().max(64).optional(),
  notes: z.string().max(4096).optional(),
}).passthrough();

const LabelSchema = z.object({
  id: z.string().max(256),
  name: z.string().max(256),
  color: z.string().max(64).optional(),
}).passthrough();

const SettingsSchema = z.record(z.string(), z.unknown()).nullable();

const EmailTemplateSchema = z.object({
  id: z.string().max(256),
  name: z.string().max(512),
  subject: z.string().max(1024).optional(),
  body: z.string().max(102400).optional(),
}).passthrough();

const MessageLabelsSchema = z.record(z.string(), z.array(z.string().max(256)));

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
  restore: (accountId: string, value: T) => Promise<void>;
}

const RESTORE_SLOTS: RestoreSlot<any>[] = [
  { filename: 'contacts.json',       schema: z.array(ContactSchema),       restore: (id, value) => writeStorage(`contacts:${id}`, value) },
  { filename: 'labels.json',         schema: z.array(LabelSchema),         restore: (id, value) => writeStorage(`labels:${id}`, value) },
  { filename: 'messageLabels.json',  schema: MessageLabelsSchema,          restore: (id, value) => writeStorage(`messageLabels:${id}`, value) },
  {
    filename: 'settings.json',
    schema: SettingsSchema,
    restore: async (id, value) => {
      // Older archives stored null when the separate settings slot was empty; keep current settings.
      if (value) await setAccountSettings(id, value);
    },
  },
  { filename: 'emailTemplates.json', schema: z.array(EmailTemplateSchema), restore: (id, value) => writeStorage(`emailTemplates:${id}`, value) },
  { filename: 'contactGroups.json',  schema: z.array(ContactGroupSchema),  restore: (id, value) => writeStorage(`contactGroups:${id}`, value) },
  { filename: 'autoSortRules.json',  schema: z.array(storedAutoSortRuleSchema), restore: (id, value) => saveRules(id, value as AutoSortRule[]) },
  { filename: 'savedFilters.json',   schema: z.array(SavedFilterSchema),   restore: (id, value) => saveFilters(id, value as SavedFilter[]) },
  { filename: 'subscriptions.json',  schema: z.array(SubscriptionSchema),  restore: (id, value) => writeStorage(`subscriptions:${id}`, value as EmailSubscription[]) },
  {
    filename: 'hotkeys.json',
    schema: z.array(HotkeySchema).nullable(),
    restore: async (id, value) => {
      if (value !== null) await writeStorage(`hotkeys:${id}`, value);
    },
  },
];

// ─── GET: create backup ───────────────────────────────────────────────────────

export async function GET() {
  const session = await getSession();

  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const contacts      = await readStorage<unknown[]>(`contacts:${session.accountId}`, []);
    const labels        = await readStorage<unknown[]>(`labels:${session.accountId}`, []);
    const messageLabels = await readStorage<Record<string, string[]>>(`messageLabels:${session.accountId}`, {});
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
    const formData = await request.formData();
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
    const pendingWrites: Array<{ filename: string; restore: () => Promise<void> }> = [];
    const errors: string[] = [];

    for (const slot of RESTORE_SLOTS) {
      const content = entries.get(slot.filename);
      if (!content) continue;

      try {
        const validated = slot.schema.parse(JSON.parse(content.toString('utf8')));
        pendingWrites.push({
          filename: slot.filename,
          restore: () => slot.restore(session.accountId, validated),
        });
      } catch (err) {
        // Log detail server-side, return generic message to client.
        logger.error('[Restore] Failed to restore slot', {
          filename: slot.filename,
          accountId: session.accountId,
          error: String(err),
        });
        errors.push(`Failed to restore ${slot.filename}`);
      }
    }

    let restoredCount = 0;
    for (const write of pendingWrites) {
      try {
        await write.restore();
        restoredCount++;
      } catch (err) {
        logger.error('[Restore] Failed to restore slot', {
          filename: write.filename,
          accountId: session.accountId,
          error: String(err),
        });
        errors.push(`Failed to restore ${write.filename}`);
      }
    }

    return NextResponse.json({
      success: true,
      restored: restoredCount,
      ...(errors.length > 0 && { errors }),
    });
  } catch (error) {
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
