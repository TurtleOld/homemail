'use client';

import { AlertTriangle, HardDrive } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { MailboxQuota as MailboxQuotaValue } from '@/lib/types';
import { formatQuotaBytes, isQuotaWarning } from '@/lib/quota';
import { cn } from '@/lib/utils';

interface MailboxQuotaProps {
  quota?: MailboxQuotaValue | null;
}

export function MailboxQuota({ quota }: MailboxQuotaProps) {
  const t = useTranslations('quota');

  if (
    !quota ||
    typeof quota.used !== 'number' ||
    !Number.isFinite(quota.used) ||
    typeof quota.hardLimit !== 'number' ||
    !Number.isFinite(quota.hardLimit) ||
    quota.hardLimit <= 0
  ) {
    return null;
  }

  const used = Math.max(0, quota.used);
  const percent = Math.min(100, Math.round((used / quota.hardLimit) * 100));
  const remaining = Math.max(0, quota.hardLimit - used);
  const warning = isQuotaWarning(quota);

  return (
    <div className="border-t border-border p-3">
      <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
        <span className="flex items-center gap-1.5 font-medium text-foreground/80">
          <HardDrive className="h-3.5 w-3.5" />
          {t('label')}
        </span>
        <span className="tabular-nums text-muted-foreground">
          {t('usedOf', {
            used: formatQuotaBytes(used),
            limit: formatQuotaBytes(quota.hardLimit),
          })}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={t('label')}
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-1.5 w-full overflow-hidden rounded-full bg-border"
      >
        <div
          className={cn('h-full rounded-full', warning ? 'bg-destructive' : 'bg-primary')}
          style={{ width: `${percent}%` }}
        />
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px]">
        <span className="text-muted-foreground">
          {t('available', { available: formatQuotaBytes(remaining) })}
        </span>
        {warning && (
          <span role="status" className="flex items-center gap-1 font-medium text-destructive">
            <AlertTriangle className="h-3 w-3" />
            {t('almostFull')}
          </span>
        )}
      </div>
    </div>
  );
}
