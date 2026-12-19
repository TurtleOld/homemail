'use client';

import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { DelayedSendCapability, ScheduledSubmission } from '@/providers/mail-provider';
import type { MigratedScheduledSummary } from '@/lib/scheduled-message-migration';

interface ScheduledResponse {
  items: ScheduledSubmission[];
  capability: DelayedSendCapability;
  migrated: MigratedScheduledSummary[];
}

interface ScheduledSendPanelProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Reads the CSRF cookie into a request header for mutating calls.
 *
 * Returns:
 *   Header map with the token, or an empty map when no cookie exists.
 */
function csrfHeader(): Record<string, string> {
  if (typeof document === 'undefined') return {};
  const match = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return match ? { 'x-csrf-token': decodeURIComponent(match[1]!) } : {};
}

/**
 * Fetches the scheduled submissions and capability state.
 *
 * Returns:
 *   Server response with pending submissions and migrated records.
 *
 * Raises:
 *   Error: The request failed.
 */
async function loadScheduled(): Promise<ScheduledResponse> {
  const res = await fetch('/api/mail/scheduled', { cache: 'no-store' });
  if (!res.ok) {
    throw new Error('Failed to load scheduled messages');
  }
  return res.json();
}

/**
 * Shows delayed submissions the server holds and lets the user cancel them.
 *
 * Args:
 *   props: Dialog visibility and close handler.
 */
export function ScheduledSendPanel({ open, onClose }: ScheduledSendPanelProps) {
  const t = useTranslations('scheduled');
  const tCommon = useTranslations('common');
  const queryClient = useQueryClient();

  const { data, isPending, isError, refetch } = useQuery<ScheduledResponse>({
    queryKey: ['scheduled-messages'],
    queryFn: loadScheduled,
    enabled: open,
    retry: false,
  });

  type PendingAction = 'cancel' | 'sendNow' | 'resolve';
  const pendingIdsRef = useRef<Map<string, PendingAction>>(new Map());
  const [pendingByRecord, setPendingByRecord] = useState<Record<string, PendingAction>>({});

  const syncPending = () => {
    setPendingByRecord(Object.fromEntries(pendingIdsRef.current));
  };

  const runRowAction = async (
    id: string,
    action: PendingAction,
    task: () => Promise<unknown>
  ) => {
    if (pendingIdsRef.current.has(id)) return;
    pendingIdsRef.current.set(id, action);
    syncPending();
    try {
      await task();
    } catch {
      // Mutation callbacks report the failure to the user.
    } finally {
      pendingIdsRef.current.delete(id);
      syncPending();
    }
  };

  /** Refreshes the panel after canceling or releasing a submission. */
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['scheduled-messages'] }),
      queryClient.invalidateQueries({ queryKey: ['folders'] }),
      queryClient.invalidateQueries({ queryKey: ['messages'] }),
    ]);

  const cancelMutation = useMutation({
    mutationFn: async (submissionId: string) => {
      const res = await fetch(
        `/api/mail/scheduled/${encodeURIComponent(submissionId)}/cancel`,
        { method: 'POST', headers: csrfHeader() },
      );
      if (!res.ok) {
        throw new Error('Failed to cancel scheduled message');
      }
    },
    onSuccess: async () => {
      toast.success(t('cancelSuccess'));
      await refresh();
    },
    onError: () => {
      toast.error(t('cancelError'));
    },
  });

  const sendNowMutation = useMutation({
    mutationFn: async (submissionId: string) => {
      const res = await fetch(
        `/api/mail/scheduled/${encodeURIComponent(submissionId)}/send-now`,
        { method: 'POST', headers: csrfHeader() },
      );
      if (!res.ok) {
        throw new Error('Failed to send scheduled message now');
      }
    },
    onSuccess: async () => {
      toast.success(t('sendNowSuccess'));
      await refresh();
    },
    onError: () => {
      toast.error(t('sendNowError'));
    },
  });

  const resolveMigrationMutation = useMutation({
    mutationFn: async ({ action, id }: { action: 'retry' | 'discard'; id: string }) => {
      const res = await fetch('/api/mail/scheduled', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...csrfHeader() },
        body: JSON.stringify({ action, id }),
      });
      if (!res.ok) {
        throw new Error('Failed to update migrated scheduled message');
      }
      const body = (await res.json().catch(() => null)) as { outcome?: string } | null;
      return { action, id, outcome: body?.outcome ?? null };
    },
    onSuccess: ({ action, id, outcome }) => {
      if (action === 'discard') {
        toast.success(t('discardSuccess'));
      } else if (outcome === 'migrated') {
        toast.success(t('retrySuccess'));
      } else {
        toast.error(t('retryError'));
      }
      void refresh();
    },
    onError: (_error, variables) => {
      toast.error(variables.action === 'retry' ? t('retryError') : t('loadError'));
    },
  });

  const items = data?.items ?? [];
  const migrated = data?.migrated ?? [];
  const capability = data?.capability;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[80vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription className="sr-only">{t('title')}</DialogDescription>
        </DialogHeader>
        {capability && !capability.supported && (
          <p
            className="rounded-md border border-[hsl(var(--status-warning)/0.35)] bg-[hsl(var(--status-warning)/0.1)] p-3 text-sm"
            role="status"
          >
            {t('unavailableHint')}
          </p>
        )}
        {isPending ? (
          <p className="text-sm text-muted-foreground">{tCommon('loading')}</p>
        ) : isError ? (
          <div className="space-y-2">
            <p className="text-sm text-destructive">{t('loadError')}</p>
            <Button size="sm" variant="ghost" onClick={() => void refetch()}>
              {tCommon('retry')}
            </Button>
          </div>
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('empty')}</p>
        ) : (
          <ul className="space-y-2">
            {items.map((item) => (
              <li key={item.id} className="rounded-md border p-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">
                      {item.subject || tCommon('noSubject')}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {item.to?.map((recipient) => recipient.email).join(', ')}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t('updatedAt', { date: new Date(item.sendAt).toLocaleString() })}
                    </p>
                  </div>
                  <div className="flex flex-shrink-0 gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void runRowAction(item.id, 'sendNow', () =>
                          sendNowMutation.mutateAsync(item.id)
                        )
                      }
                      disabled={Boolean(pendingByRecord[item.id])}
                    >
                      {t('sendNow')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void runRowAction(item.id, 'cancel', () =>
                          cancelMutation.mutateAsync(item.id)
                        )
                      }
                      disabled={Boolean(pendingByRecord[item.id])}
                    >
                      {pendingByRecord[item.id] === 'cancel' ? t('canceling') : t('cancel')}
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        {migrated.length > 0 && (
          <div className="mt-4 space-y-2 border-t pt-3">
            <h3 className="text-sm font-semibold">{t('migratedTitle')}</h3>
            <ul className="space-y-2">
              {migrated.map((record) => (
                <li key={record.id} className="rounded-md border p-3">
                  <p className="truncate text-sm font-medium">
                    {record.subject || tCommon('noSubject')}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {record.status === 'needs_review'
                      ? t('migratedNeedsReview')
                      : record.status === 'failed'
                        ? t('migratedFailed')
                        : t('migratedRetained')}
                  </p>
                  {record.reason && (
                    <p className="text-xs text-muted-foreground">{record.reason}</p>
                  )}
                  <div className="mt-2 flex gap-2">
                    {record.status !== 'needs_review' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          void runRowAction(record.id, 'resolve', () =>
                            resolveMigrationMutation.mutateAsync({
                              action: 'retry',
                              id: record.id,
                            })
                          )
                        }
                        disabled={Boolean(pendingByRecord[record.id])}
                      >
                        {t('retry')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void runRowAction(record.id, 'resolve', () =>
                          resolveMigrationMutation.mutateAsync({
                            action: 'discard',
                            id: record.id,
                          })
                        )
                      }
                      disabled={Boolean(pendingByRecord[record.id])}
                    >
                      {t('discard')}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
