import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/session';
import { z } from 'zod';
import { logger } from '@/lib/logger';
import { getMailProviderForAccount } from '@/lib/get-provider';
import { getAccountSettings, updateAccountSettings } from '@/lib/settings-store';
import { oauthReauthorizationResponse } from '@/lib/mail-route-errors';

const settingsSchema = z.object({
  signature: z.string().optional(),
  signatures: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        content: z.string(),
        isDefault: z.boolean().optional(),
        context: z.enum(['work', 'personal', 'autoReply', 'general']).optional(),
      })
    )
    .optional(),
  theme: z.enum(['light', 'dark', 'system']).optional(),
  autoReply: z
    .object({
      enabled: z.boolean(),
      subject: z.string().optional(),
      message: z.string().optional(),
      schedule: z
        .object({
          enabled: z.boolean().optional(),
          startDate: z.string().optional(),
          endDate: z.string().optional(),
          startTime: z.string().optional(),
          endTime: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  forwarding: z
    .object({
      enabled: z.boolean().optional(),
      email: z
        .string()
        .optional()
        .refine(
          (val) => {
            if (val === undefined || val === '') return true;
            return z.string().email().safeParse(val).success;
          },
          { message: 'Invalid email' }
        ),
      keepCopy: z.boolean().optional(),
    })
    .optional(),
  aliases: z
    .array(
      z.object({
        id: z.string(),
        email: z.string().email(),
        name: z.string().optional(),
      })
    )
    .optional(),
  undoSendSeconds: z.union([z.literal(0), z.literal(5), z.literal(10), z.literal(15)]).optional(),
  locale: z
    .object({
      language: z.enum(['ru', 'en']).optional(),
      dateFormat: z.enum(['DD.MM.YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD']).optional(),
      timeFormat: z.enum(['24h', '12h']).optional(),
      timezone: z.string().optional(),
    })
    .optional(),
  ui: z
    .object({
      density: z.enum(['compact', 'comfortable', 'spacious']).optional(),
      messagesPerPage: z.number().int().min(10).max(100).optional(),
      sortBy: z.enum(['date', 'from', 'subject', 'size']).optional(),
      sortOrder: z.enum(['asc', 'desc']).optional(),
      groupBy: z.enum(['none', 'date', 'sender']).optional(),
    })
    .optional(),
  customTheme: z
    .object({
      name: z.string(),
      colors: z
        .object({
          primary: z.string().optional(),
          secondary: z.string().optional(),
          accent: z.string().optional(),
        })
        .optional(),
    })
    .nullable()
    .optional(),
  notifications: z
    .object({
      enabled: z.boolean().optional(),
      browser: z.boolean().optional(),
      onlyImportant: z.boolean().optional(),
      sound: z.boolean().optional(),
    })
    .optional(),
  accessibility: z
    .object({
      fontSize: z.number().int().min(12).max(24).optional(),
      highContrast: z.boolean().optional(),
      reducedMotion: z.boolean().optional(),
      screenReaderMode: z.boolean().optional(),
    })
    .optional(),
});

type SettingsPatch = z.infer<typeof settingsSchema>;

const settingsLocks = new Map<string, Promise<unknown>>();

/**
 * Serializes settings mutations of one account.
 *
 * Two tabs saving aliases would otherwise read the same previous list and send
 * competing Identity/set requests, leaving the saved settings and the server
 * disagreeing about which addresses remain. The queue releases the next caller
 * even when the current mutation fails.
 *
 * Args:
 *   accountId: Account whose settings are being changed.
 *   task: Settings mutation to run while the account is locked.
 *
 * Returns:
 *   The value returned by `task`.
 */
async function withSettingsLock<T>(accountId: string, task: () => Promise<T>): Promise<T> {
  const previous = settingsLocks.get(accountId) ?? Promise.resolve();
  const run: Promise<T> = previous.catch(() => undefined).then(() => task());
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  settingsLocks.set(accountId, tail);

  try {
    return await run;
  } finally {
    if (settingsLocks.get(accountId) === tail) {
      settingsLocks.delete(accountId);
    }
  }
}

/**
 * Apply a request body to the stored settings of one account.
 *
 * Every field is optional in a request, so absent fields keep their stored
 * value and nested objects are merged one level deep instead of replaced.
 *
 * Args:
 *   current: Settings currently stored for the account.
 *   patch: Fields received in the request body.
 *
 * Returns:
 *   The settings to persist.
 */
function mergeSettings(current: Record<string, any>, patch: SettingsPatch): Record<string, any> {
  return {
    signature: patch.signature !== undefined ? patch.signature : current.signature,
    signatures: patch.signatures !== undefined ? patch.signatures : current.signatures,
    theme: patch.theme !== undefined ? patch.theme : current.theme,
    customTheme:
      patch.customTheme === null
        ? undefined
        : patch.customTheme !== undefined
          ? patch.customTheme
          : current.customTheme,
    autoReply: patch.autoReply
      ? {
          ...current.autoReply,
          ...patch.autoReply,
          schedule: patch.autoReply.schedule
            ? { ...current.autoReply.schedule, ...patch.autoReply.schedule }
            : current.autoReply.schedule,
        }
      : current.autoReply,
    forwarding: patch.forwarding
      ? { ...current.forwarding, ...patch.forwarding }
      : current.forwarding,
    aliases: patch.aliases !== undefined ? patch.aliases : current.aliases,
    undoSendSeconds:
      patch.undoSendSeconds !== undefined ? patch.undoSendSeconds : current.undoSendSeconds,
    locale: patch.locale ? { ...current.locale, ...patch.locale } : current.locale,
    ui: patch.ui ? { ...current.ui, ...patch.ui } : current.ui,
    notifications: patch.notifications
      ? { ...current.notifications, ...patch.notifications }
      : current.notifications,
    accessibility: patch.accessibility
      ? { ...current.accessibility, ...patch.accessibility }
      : current.accessibility,
  };
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    logger.info(`[Settings] GET request from accountId: ${session.accountId}`);
    const settings = await getAccountSettings(session.accountId);

    logger.info(`[Settings] Returning for accountId ${session.accountId}:`, {
      theme: settings.theme,
      customTheme: settings.customTheme,
    });
    return NextResponse.json(settings);
  } catch (error) {
    logger.error('Failed to get settings:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    logger.info(`[Settings] POST request from accountId: ${session.accountId}`);
    const body = await request.json();
    const data = settingsSchema.parse(body);
    logger.info(`[Settings] Saving theme: ${data.theme}, customTheme:`, data.customTheme);

    type SettingsPostOutcome =
      | { response: NextResponse }
      | { settings: Awaited<ReturnType<typeof updateAccountSettings>> };
    const outcome = await withSettingsLock<SettingsPostOutcome>(session.accountId, async () => {
      if (data.aliases !== undefined) {
        const currentSettings = await getAccountSettings(session.accountId);
        const previousAliases: Array<{ email: string }> = Array.isArray(currentSettings.aliases)
          ? currentSettings.aliases
          : [];

        try {
          const provider = getMailProviderForAccount(session.accountId);
          if (typeof provider.syncAliases === 'function') {
            const identities = data.aliases.map((alias) => ({
              email: alias.email,
              name: alias.name,
            }));
            const desiredEmails = new Set(
              data.aliases.map((alias) => alias.email.toLowerCase())
            );
            const removedEmails = previousAliases
              .map((alias) => alias.email)
              .filter((email) => !desiredEmails.has(email.toLowerCase()));

            if (removedEmails.length > 0) {
              await provider.syncAliases(session.accountId, identities, {
                removedEmails,
              });
            } else {
              await provider.syncAliases(session.accountId, identities);
            }
            logger.info(`Synchronized ${data.aliases.length} aliases with server`);
          }
        } catch (error) {
          const reauthorization = oauthReauthorizationResponse(error);
          if (reauthorization) {
            return { response: reauthorization };
          }
          logger.error('Failed to synchronize aliases with server:', error);
          return {
            response: NextResponse.json(
              { error: 'Failed to synchronize aliases with server' },
              { status: 500 }
            ),
          };
        }
      }

      const updatedSettings = await updateAccountSettings(session.accountId, (currentSettings) =>
        mergeSettings(currentSettings, data)
      );
      logger.info(`[Settings] Saved for accountId ${session.accountId}:`, {
        theme: updatedSettings.theme,
        customTheme: updatedSettings.customTheme,
      });
      return { settings: updatedSettings };
    });

    if ('response' in outcome) {
      return outcome.response;
    }

    // Return the canonical value that was actually persisted. Clients can update
    // their shared settings cache immediately instead of waiting for a second GET.
    return NextResponse.json(outcome.settings);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      logger.error('Settings validation error:', error.issues);
      return NextResponse.json({ error: 'Invalid input', details: error.issues }, { status: 400 });
    }
    logger.error('Failed to save settings:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
