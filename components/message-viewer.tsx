'use client';

import { useEffect, useRef, useCallback, useMemo, useState, type ReactNode } from 'react';
import { useParams } from 'next/navigation';
import type { MessageDetail, Label } from '@/lib/types';
import { formatDate } from '@/lib/utils';
import { useLocaleSettings } from '@/lib/hooks';
import { sanitizeHtml } from '@/lib/sanitize';
import { buildPrintDocument } from '@/lib/message-print';
import { htmlToPlainText } from '@/lib/translation';
import { Button } from '@/components/ui/button';
import {
  Mail,
  Star,
  StarOff,
  Reply,
  ReplyAll,
  Forward,
  Trash2,
  Download,
  AlertCircle,
  AlertTriangle,
  Inbox,
  Tag,
  X,
  FileDown,
  Printer,
  Eye,
  Languages,
  MoreHorizontal,
  ChevronLeft,
  Archive,
  FileCode,
} from 'lucide-react';
import { toast } from 'sonner';
import { Skeleton } from '@/components/ui/skeleton';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { AttachmentPreview } from '@/components/attachment-preview';
import { MessageTranslator } from '@/components/message-translator';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { DEFAULT_ACCENT_HEX } from '@/lib/theme-colors';

interface MessageViewerProps {
  message: MessageDetail | null;
  onReply?: () => void;
  onReplyAll?: () => void;
  onForward?: () => void;
  onArchive?: () => void;
  onDelete?: () => void;
  onSpam?: () => void;
  onNotSpam?: () => void;
  isSpam?: boolean;
  onStar?: (starred: boolean) => void;
  onMarkRead?: (read: boolean) => void;
  onToggleImportant?: (important: boolean) => void;
  isLoading?: boolean;
  hasSelection?: boolean;
  isMobile?: boolean;
  onBack?: () => void;
  error?: Error | null;
  inlineComposer?: ReactNode;
  embedded?: boolean;
  hideSubject?: boolean;
  showReplyActions?: boolean;
}

async function getLabels(): Promise<Label[]> {
  const res = await fetch('/api/mail/labels');
  if (!res.ok) {
    throw new Error('Failed to load labels');
  }
  return res.json();
}

type MessageLabelChanges = {
  addLabelIds?: string[];
  removeLabelIds?: string[];
};

async function updateMessageLabels(
  messageId: string,
  changes: MessageLabelChanges,
): Promise<void> {
  const res = await fetch(`/api/mail/messages/${encodeURIComponent(messageId)}/labels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(changes),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to update labels');
  }
}

function applyLabelChanges(
  labels: string[] | undefined,
  changes: MessageLabelChanges,
): string[] {
  const removed = new Set(changes.removeLabelIds ?? []);
  const next = (labels ?? []).filter((labelId) => !removed.has(labelId));
  for (const labelId of changes.addLabelIds ?? []) {
    if (!next.includes(labelId)) {
      next.push(labelId);
    }
  }
  return next;
}

export function MessageViewer({
  message,
  onReply,
  onReplyAll,
  onForward,
  onArchive,
  onDelete,
  onSpam,
  onNotSpam,
  isSpam = false,
  onStar,
  onMarkRead,
  onToggleImportant,
  isLoading = false,
  hasSelection = false,
  isMobile = false,
  onBack,
  error,
  inlineComposer,
  embedded = false,
  hideSubject = false,
  showReplyActions = true,
}: MessageViewerProps) {
  const localeSettings = useLocaleSettings();
  const urlParams = useParams();
  const locale = urlParams.locale as string;
  const t = useTranslations('messageViewer');
  const tCommon = useTranslations('common');
  const markedAsReadRef = useRef<Set<string>>(new Set());
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [iframeHeight, setIframeHeight] = useState(300);
  const [previewAttachment, setPreviewAttachment] = useState<{
    id: string;
    filename: string;
    mime: string;
  } | null>(null);
  const [showTranslator, setShowTranslator] = useState(false);
  const queryClient = useQueryClient();

  const { data: labels = [] } = useQuery({
    queryKey: ['labels'],
    queryFn: getLabels,
  });

  const updateLabelsMutation = useMutation({
    mutationFn: (variables: { messageId: string } & MessageLabelChanges) =>
      updateMessageLabels(variables.messageId, {
        addLabelIds: variables.addLabelIds,
        removeLabelIds: variables.removeLabelIds,
      }),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ['message', variables.messageId] });
      queryClient.invalidateQueries({ queryKey: ['messages'] });
      queryClient.invalidateQueries({ queryKey: ['mail-thread'] });
      queryClient.setQueryData(
        ['message', variables.messageId],
        (old: MessageDetail | undefined) => {
          if (!old) return old;
          return { ...old, labels: applyLabelChanges(old.labels, variables) };
        }
      );
      toast.success(t('labelsUpdated'));
    },
    onError: (error: Error) => {
      toast.error(error.message || t('labelsUpdateError'));
    },
  });

  const body = message?.body;

  const syncIframeHeight = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;

    try {
      const doc = iframe.contentDocument;
      if (!doc) return;
      const emailShell = doc.querySelector<HTMLElement>('.email-shell');
      const nextHeight = Math.max(emailShell?.scrollHeight || doc.body?.scrollHeight || 0, 300);
      setIframeHeight(nextHeight);
    } catch {
      // srcDoc should stay accessible; ignore if browser temporarily blocks measurement
    }
  }, []);

  const sanitizedHtml = useMemo(() => {
    if (!body) return '';

    try {
      const htmlBody = body.html;
      const textBody = body.text;

      if (htmlBody && typeof htmlBody === 'string' && htmlBody.trim().length > 0) {
        return sanitizeHtml(htmlBody, false);
      }
      if (textBody && typeof textBody === 'string' && textBody.trim().length > 0) {
        const escaped = textBody
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#039;')
          .replace(/\n/g, '<br>');
        return `<p>${escaped}</p>`;
      }
    } catch (error) {
      console.error('Error sanitizing HTML:', error);
      return '';
    }

    return '';
  }, [body]);

  const [isDark, setIsDark] = useState(() => {
    if (typeof document === 'undefined') return false;
    return document.documentElement.classList.contains('dark');
  });

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const update = () => setIsDark(root.classList.contains('dark'));
    update();
    const observer =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(update) : null;
    observer?.observe(root, { attributes: true, attributeFilter: ['class'] });
    window.addEventListener('homemail-theme-change', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('homemail-theme-change', update);
    };
  }, []);

  const isTableLayout = useMemo(() => {
    if (!sanitizedHtml) return false;
    const trimmed = sanitizedHtml.trim();
    return /^<table[\s>]/i.test(trimmed);
  }, [sanitizedHtml]);

  const iframeSrcDoc = useMemo(() => {
    if (!sanitizedHtml) return '';
    const shellBg = isDark ? 'hsl(220, 24%, 12%)' : '#f4f7fb';
    const paperBg = '#ffffff';
    const textColor = '#111827';
    const codeBg = '#f3f4f6';
    const blockquoteBg = '#f8fafc';
    const blockquoteBorder = '#dbe4f0';
    const blockquoteText = '#334155';
    return [
      '<!DOCTYPE html>',
      '<html>',
      '<head>',
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      // `'self'` would resolve to the srcDoc document's opaque origin, not this app's origin.
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${typeof window !== 'undefined' ? window.location.origin : "'self'"} data:; style-src 'unsafe-inline'">`,
      '<style>',
      '* { box-sizing: border-box; }',
      `html, body { margin: 0; padding: 0; background: ${shellBg}; }`,
      `body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; color: ${textColor}; line-height: 1.6; font-size: 15px; word-wrap: break-word; overflow-wrap: break-word; overflow-x: auto; }`,
      '.email-shell { padding: 0; }',
      `.email-content { width: 100%; max-width: none; margin: 0 auto; padding: 24px 32px; background: ${paperBg}; color: ${textColor}; border: 0; border-radius: 0; box-shadow: none; }`,
      '.email-content--table-layout { padding: 0; overflow: hidden; }',
      'p { margin: 0 0 12px 0; }',
      'p:last-child { margin-bottom: 0; }',
      'h1, h2, h3, h4, h5, h6 { margin: 0 0 12px 0; font-weight: 600; line-height: 1.3; }',
      'h1 { font-size: 24px; }',
      'h2 { font-size: 20px; }',
      'h3 { font-size: 18px; }',
      'h4 { font-size: 16px; }',
      'h5 { font-size: 14px; }',
      'h6 { font-size: 13px; }',
      'ul, ol { margin: 0 0 12px 0; padding-left: 24px; }',
      'li { margin: 4px 0; }',
      `blockquote { margin: 12px 0; padding: 12px 16px; border-left: 4px solid ${blockquoteBorder}; background: ${blockquoteBg}; color: ${blockquoteText}; }`,
      `code { padding: 2px 6px; background: ${codeBg}; border-radius: 3px; font-family: "Courier New", monospace; font-size: 0.9em; color: ${textColor}; }`,
      `pre { margin: 12px 0; padding: 12px; background: ${codeBg}; border-radius: 4px; overflow-x: auto; }`,
      'pre code { padding: 0; background: transparent; }',
      'a { color: #2563eb; text-decoration: underline; }',
      'a:hover { color: #1d4ed8; }',
      'img { max-width: 100%; height: auto; display: block; }',
      'img[align="left"] { float: left; margin: 0 16px 12px 0; }',
      'img[align="right"] { float: right; margin: 0 0 12px 16px; }',
      'img[align="center"] { display: block; margin: 12px auto; float: none; }',
      'table { max-width: 100%; border-collapse: collapse; margin-left: auto; margin-right: auto; }',
      'table td, table th { word-wrap: break-word; }',
      `table th { font-weight: 600; color: ${textColor}; }`,
      'table[role="presentation"] { border: none !important; }',
      'table[role="presentation"] td { border: none !important; }',
      'div[align="center"] { text-align: center; }',
      'div[align="left"] { text-align: left; }',
      'div[align="right"] { text-align: right; }',
      'p[align="center"] { text-align: center; }',
      'p[align="left"] { text-align: left; }',
      'p[align="right"] { text-align: right; }',
      'td[align="center"], th[align="center"] { text-align: center; }',
      'td[align="left"], th[align="left"] { text-align: left; }',
      'td[align="right"], th[align="right"] { text-align: right; }',
      'td[valign="top"], th[valign="top"] { vertical-align: top; }',
      'td[valign="middle"], th[valign="middle"] { vertical-align: middle; }',
      'td[valign="bottom"], th[valign="bottom"] { vertical-align: bottom; }',
      'table[align="center"] { margin-left: auto; margin-right: auto; }',
      'table[align="left"] { margin-left: 0; margin-right: auto; }',
      'table[align="right"] { margin-left: auto; margin-right: 0; }',
      'body, body * { max-width: 100%; }',
      '@media (max-width: 600px) {',
      '  body { font-size: 14px; }',
      '  .email-shell { padding: 0; }',
      '  .email-content { padding: 14px; border-radius: 0; }',
      '  img[align="left"], img[align="right"] { float: none; display: block; margin: 12px auto; }',
      '  table { font-size: 14px; max-width: 100% !important; }',
      '  table td, table th { word-wrap: break-word; }',
      '}',
      '</style>',
      '</head>',
      `<body><div class="email-shell"><div class="email-content${isTableLayout ? ' email-content--table-layout' : ''}">${sanitizedHtml}</div></div></body>`,
      '</html>',
    ].join('');
  }, [sanitizedHtml, isDark, isTableLayout]);

  const messageLabelObjects = useMemo(() => {
    if (!message?.labels) return [];
    return labels.filter((label) => message.labels?.includes(label.id));
  }, [message?.labels, labels]);

  const handleMarkRead = useCallback(async () => {
    if (!message) return;
    try {
      const response = await fetch(`/api/mail/messages/${encodeURIComponent(message.id)}/flags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unread: false }),
      });
      if (!response.ok) throw new Error(t('markReadError'));
      onMarkRead?.(true);
    } catch (error) {
      console.error('Failed to update read status:', error);
      toast.error(t('markReadError'));
    }
  }, [message, onMarkRead, t]);

  const handleMarkUnread = useCallback(async () => {
    if (!message) return;
    try {
      const response = await fetch(`/api/mail/messages/${encodeURIComponent(message.id)}/flags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unread: true }),
      });
      if (!response.ok) throw new Error(t('markUnreadError'));
      onMarkRead?.(false);
    } catch {
      toast.error(t('markUnreadError'));
    }
  }, [message, onMarkRead, t]);

  useEffect(() => {
    if (!message || !message.flags) return;
    if (message.flags.unread && !markedAsReadRef.current.has(message.id)) {
      markedAsReadRef.current.add(message.id);
      handleMarkRead();
    }
  }, [message, handleMarkRead]);

  useEffect(() => {
    if (!iframeSrcDoc) return;

    const raf = window.requestAnimationFrame(syncIframeHeight);
    const timeouts = [120, 400, 1200, 2400].map((delay) =>
      window.setTimeout(syncIframeHeight, delay)
    );

    return () => {
      window.cancelAnimationFrame(raf);
      timeouts.forEach((timeout) => window.clearTimeout(timeout));
    };
  }, [iframeSrcDoc, syncIframeHeight]);

  if (isLoading && hasSelection) {
    return (
      <div className="mail-panel-surface flex h-full flex-col p-4 space-y-4">
        <div className="space-y-2">
          <Skeleton className="h-6 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
        </div>
        <div className="flex gap-2">
          <Skeleton className="h-9 w-24" />
          <Skeleton className="h-9 w-24" />
          <Skeleton className="h-9 w-24" />
        </div>
        <div className="flex-1 space-y-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-4 w-4/5" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="mail-panel-surface flex h-full items-center justify-center text-muted-foreground">
        <div className="text-center">
          <AlertCircle className="mx-auto h-12 w-12 mb-4 opacity-50 text-destructive" />
          <p className="text-destructive font-medium mb-2">{t('loadError')}</p>
          <p className="text-sm">{error.message || t('loadErrorDesc')}</p>
        </div>
      </div>
    );
  }

  if (!message) {
    return (
      <section
        className="mail-panel-surface relative flex h-full items-center justify-center overflow-hidden px-8 text-muted-foreground"
        aria-labelledby="empty-reader-title"
      >
        <div
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_center,hsl(var(--primary)/0.055),transparent_42%)]"
          aria-hidden="true"
        />
        <div className="relative max-w-sm text-center">
          <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl border border-border bg-[hsl(var(--surface-panel-muted))] text-muted-foreground shadow-[0_16px_38px_-28px_hsl(var(--shadow-soft)/0.5)]">
            <Mail className="h-7 w-7" strokeWidth={1.6} aria-hidden="true" />
          </div>
          <h2
            id="empty-reader-title"
            className="text-balance text-base font-semibold tracking-[-0.01em] text-foreground"
          >
            {t('emptyTitle')}
          </h2>
          <p className="mx-auto mt-2 max-w-xs text-pretty text-sm leading-6">{t('selectToView')}</p>
          <div className="mt-5 hidden items-center justify-center gap-1.5 text-xs text-muted-foreground lg:flex">
            <span>{t('keyboardHint')}</span>
            <kbd className="min-w-6 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground shadow-sm">
              J
            </kbd>
            <kbd className="min-w-6 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground shadow-sm">
              K
            </kbd>
          </div>
        </div>
      </section>
    );
  }

  const handleStar = async () => {
    const newStarred = !message.flags.starred;
    try {
      const response = await fetch(`/api/mail/messages/${encodeURIComponent(message.id)}/flags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ starred: newStarred }),
      });
      if (!response.ok) throw new Error(t('flagUpdateError'));
      onStar?.(newStarred);
    } catch (error) {
      console.error('Failed to update star:', error);
      toast.error(t('flagUpdateError'));
    }
  };

  const handleToggleImportant = async () => {
    if (!message || !message.flags) return;
    const newImportant = !message.flags.important;
    try {
      const response = await fetch(`/api/mail/messages/${encodeURIComponent(message.id)}/flags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ important: newImportant }),
      });
      if (!response.ok) throw new Error(t('flagUpdateError'));
      onToggleImportant?.(newImportant);
    } catch (error) {
      console.error('Failed to update important:', error);
      toast.error(t('flagUpdateError'));
    }
  };

  const handleToggleLabel = (labelId: string) => {
    if (!message) return;
    if ((message.labels || []).includes(labelId)) {
      updateLabelsMutation.mutate({ messageId: message.id, removeLabelIds: [labelId] });
    } else {
      updateLabelsMutation.mutate({ messageId: message.id, addLabelIds: [labelId] });
    }
  };

  const handleRemoveLabel = (labelId: string) => {
    if (!message) return;
    updateLabelsMutation.mutate({ messageId: message.id, removeLabelIds: [labelId] });
  };

  const handlePrint = () => {
    if (!message) return;
    const printWindow = window.open('', '_blank');
    if (!printWindow) return;
    const formatAddress = (address: { name?: string; email: string }) =>
      address.name ? `${address.name} <${address.email}>` : address.email;
    const printContent = buildPrintDocument({
      subject: message.subject || '',
      from: formatAddress(message.from),
      to: (message.to || []).map(formatAddress),
      cc: (message.cc || []).map(formatAddress),
      date: formatDate(message.date, localeSettings),
      bodyHtml: sanitizedHtml,
    });
    printWindow.document.write(printContent);
    printWindow.document.close();
    setTimeout(() => {
      printWindow.print();
      printWindow.close();
    }, 250);
  };

  const visibleAttachments = message.attachments.filter(
    (att) => !(att.disposition === 'inline' && att.mime.startsWith('image/'))
  );

  const handleSpamAction = async () => {
    if (!message) return;
    if (isSpam && onNotSpam) {
      onNotSpam();
      return;
    }
    if (!isSpam && onSpam) {
      onSpam();
      return;
    }
    try {
      const response = await fetch('/api/mail/messages/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [message.id],
          action: isSpam ? 'notSpam' : 'spam',
          payload: message.folderIds?.[0] ? { sourceFolderId: message.folderIds[0] } : undefined,
        }),
      });
      if (!response.ok) throw new Error(t('flagUpdateError'));
      queryClient.invalidateQueries({ queryKey: ['messages'] });
      queryClient.invalidateQueries({ queryKey: ['folders'] });
      queryClient.invalidateQueries({ queryKey: ['mail-quota'] });
    } catch (error) {
      console.error('Failed to move message to spam:', error);
      toast.error(t('flagUpdateError'));
    }
  };

  const attachmentSection = visibleAttachments.length > 0 ? (
    <div className="mail-panel-muted flex-shrink-0 border-y border-border px-4 py-3 max-md:px-3 max-md:py-2">
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">
        {t('attachments', { count: visibleAttachments.length })}
      </h3>
      <div className="flex flex-wrap gap-2">
        {visibleAttachments.map((att) => (
          <div
            key={att.id}
            className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-sm transition-colors hover:mail-hover-surface"
          >
            <div className="min-w-0">
              <div className="font-medium truncate max-w-[160px]">{att.filename}</div>
              <div className="text-xs text-muted-foreground">
                {(att.size / 1024).toFixed(1)} KB
              </div>
            </div>
            <div className="flex items-center gap-1">
              {(att.mime.startsWith('image/') ||
                att.mime === 'application/pdf' ||
                att.mime.startsWith('text/')) && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  onClick={() => setPreviewAttachment({
                    id: att.id,
                    filename: att.filename,
                    mime: att.mime,
                  })}
                  title={t('preview')}
                >
                  <Eye className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={() => {
                  // The browser downloads straight to disk, so an attachment
                  // never has to pass through memory here.
                  const link = document.createElement('a');
                  link.href = `/api/mail/attachments/${encodeURIComponent(att.id)}/download?messageId=${encodeURIComponent(message.id)}`;
                  document.body.appendChild(link);
                  link.click();
                  document.body.removeChild(link);
                }}
                title={t('download')}
              >
                <Download className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  ) : null;

  return (
    <div
      className={cn(
        'mail-panel-surface flex w-full flex-col',
        embedded ? 'h-auto overflow-visible' : 'h-full overflow-hidden'
      )}
      role="region"
      aria-label={t('viewerLabel')}
    >
      {/* Header — subject, from/to, auth badges, secondary actions */}
      <div className="mail-panel-muted flex-shrink-0 border-b border-border px-6 pb-4 pt-5 max-md:px-3 max-md:pb-2 max-md:pt-3">
        <div className="flex items-start gap-2">
          {isMobile && onBack && (
            <Button
              variant="ghost"
              size="icon"
              onClick={onBack}
              className="flex-shrink-0 -ml-1"
              aria-label={t('backToList')}
            >
              <ChevronLeft className="h-5 w-5" />
            </Button>
          )}
          <div className="flex-1 min-w-0">
            {!hideSubject && (
              <h2 className="font-serif text-xl font-semibold max-md:text-base break-words leading-tight">
                {message.subject || tCommon('noSubject')}
              </h2>
            )}
            <div className="mt-2 space-y-1 text-sm text-muted-foreground max-md:text-xs">
              <div className="break-words">
                <span className="font-serif font-semibold text-foreground">
                  {message.from?.name || message.from?.email}
                </span>
                {message.from?.name && (
                  <span className="ml-1 text-muted-foreground">&lt;{message.from.email}&gt;</span>
                )}
              </div>
              {message.to && message.to.length > 0 && (
                <div className="break-words text-xs text-muted-foreground">
                  {t('to')}{' '}
                  {message.to
                    .map((r) => (r?.name ? `${r.name} <${r.email || ''}>` : r?.email || ''))
                    .join(', ')}
                </div>
              )}
              {message.cc && message.cc.length > 0 && (
                <div className="break-words text-xs text-muted-foreground">
                  {t('cc')}{' '}
                  {message.cc
                    .map((c) => (c?.name ? `${c.name} <${c.email || ''}>` : c?.email || ''))
                    .join(', ')}
                </div>
              )}
              <div className="font-mono text-xs tabular-nums text-muted-foreground">
                {message.date ? formatDate(message.date, localeSettings) : tCommon('unknown')}
              </div>
            </div>
            {/* Auth badges */}
            {message.authResults && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {(['dkim', 'spf', 'dmarc'] as const).map((key) => {
                  const result = message.authResults![key];
                  if (!result || result === 'none' || result === 'pass') return null;
                  return (
                    <span
                      key={key}
                      className="inline-flex items-center rounded-full border border-destructive/30 bg-destructive/10 px-2 py-1 text-[10px] font-mono font-semibold text-destructive"
                      title={`${key.toUpperCase()}: ${result}`}
                    >
                      {key.toUpperCase()} ✗
                    </span>
                  );
                })}
              </div>
            )}
            {/* Labels */}
            {messageLabelObjects.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {messageLabelObjects.map((label) => (
                  <span
                    key={label.id}
                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium"
                    style={{
                      backgroundColor: `${label.color || DEFAULT_ACCENT_HEX}15`,
                      color: label.color || DEFAULT_ACCENT_HEX,
                      border: `1px solid ${label.color || DEFAULT_ACCENT_HEX}30`,
                    }}
                  >
                    {label.name}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemoveLabel(label.id);
                      }}
                      className="hover:opacity-70"
                      aria-label={t('removeLabel', { name: label.name })}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
          {/* Persistent reader actions */}
          <div className="flex flex-shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="icon"
              onClick={onArchive}
              className="h-9 w-9"
              aria-label={t('archive')}
              title={t('archive')}
            >
              <Archive className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={onDelete}
              className="h-9 w-9 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              aria-label={t('delete')}
              title={t('delete')}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={handleMarkUnread}
              className="h-9 w-9"
              aria-label={t('markUnread')}
              title={t('markUnread')}
            >
              <Mail className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={handleStar}
              title={message.flags?.starred ? t('removeFromFavorites') : t('addToFavorites')}
              aria-label={message.flags?.starred ? t('removeFromFavorites') : t('addToFavorites')}
              className="h-9 w-9"
            >
              {message.flags?.starred ? (
                <Star className="h-4 w-4 fill-[hsl(var(--starred))] text-[hsl(var(--starred))]" />
              ) : (
                <Star className="h-4 w-4 text-muted-foreground" />
              )}
            </Button>
            {/* Overflow menu — secondary actions */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-9 w-9"
                  aria-label={t('moreActions')}
                >
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-56 rounded-xl border-border bg-popover p-1"
              >
                <DropdownMenuItem
                  onClick={handleToggleImportant}
                  className="cursor-pointer rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
                >
                  <AlertCircle
                    className={`mr-2 h-4 w-4 ${message.flags?.important ? 'fill-[hsl(var(--status-warning))] text-[hsl(var(--status-warning))]' : ''}`}
                  />
                  {message.flags?.important ? t('removeImportance') : t('markImportant')}
                </DropdownMenuItem>
                {message.flags?.unread && (
                  <DropdownMenuItem
                    onClick={handleMarkRead}
                    className="cursor-pointer rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
                  >
                    <Mail className="mr-2 h-4 w-4" />
                    {t('markRead')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onClick={() => setShowTranslator(!showTranslator)}
                  className="cursor-pointer rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
                >
                  <Languages className="mr-2 h-4 w-4" />
                  {t('translate')}
                </DropdownMenuItem>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger className="cursor-pointer rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]">
                    <Tag className="mr-2 h-4 w-4" />
                    {t('labels')}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="w-48 rounded-xl border-border bg-popover p-1">
                    {labels.length === 0 ? (
                      <div className="p-3 text-sm text-muted-foreground">{t('noLabels')}</div>
                    ) : (
                      labels.map((label) => {
                        const isSelected = message?.labels?.includes(label.id) || false;
                        return (
                          <DropdownMenuItem
                            key={label.id}
                            onClick={() => handleToggleLabel(label.id)}
                            className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
                          >
                            <div
                              className="w-3 h-3 rounded-full flex-shrink-0"
                              style={{ backgroundColor: label.color || 'hsl(var(--action-primary))' }}
                            />
                            <span className="flex-1">{label.name}</span>
                            {isSelected && <span className="text-xs text-muted-foreground">✓</span>}
                          </DropdownMenuItem>
                        );
                      })
                    )}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuItem
                  onClick={handleSpamAction}
                  className="cursor-pointer rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
                >
                  {isSpam ? (
                    <Inbox className="mr-2 h-4 w-4" />
                  ) : (
                    <AlertTriangle className="mr-2 h-4 w-4" />
                  )}
                  {isSpam ? t('notSpam') : t('toSpam')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    if (!message) return;
                    // No 'noopener': "Return to message" on the source page closes via window.opener.
                    window.open(
                      `/${locale}/mail/messages/${encodeURIComponent(message.id)}/source`,
                      '_blank'
                    );
                  }}
                  className="cursor-pointer rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
                >
                  <FileCode className="mr-2 h-4 w-4" />
                  {t('showOriginal')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    if (!message) return;
                    window.open(
                      `/api/mail/messages/${encodeURIComponent(message.id)}/source?download=1`,
                      '_blank'
                    );
                  }}
                  className="cursor-pointer rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
                >
                  <Download className="mr-2 h-4 w-4" />
                  {t('exportEml')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    if (!message) return;
                    window.open(
                      `/api/mail/messages/${encodeURIComponent(message.id)}/export?format=pdf`,
                      '_blank'
                    );
                  }}
                  className="cursor-pointer rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
                >
                  <FileDown className="mr-2 h-4 w-4" />
                  {t('exportPdf')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={handlePrint}
                  className="cursor-pointer rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
                >
                  <Printer className="mr-2 h-4 w-4" />
                  {t('print')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </div>

      {/* Scrollable body */}
      <div className={cn('flex flex-1 flex-col', embedded ? 'overflow-visible' : 'overflow-auto')}>
        {iframeSrcDoc ? (
          <iframe
            ref={iframeRef}
            sandbox="allow-same-origin allow-popups"
            referrerPolicy="no-referrer"
            srcDoc={iframeSrcDoc}
            onLoad={syncIframeHeight}
            className="w-full border-0 min-h-[300px]"
            style={{ height: iframeHeight }}
            title={t('contentFrame')}
          />
        ) : (
          <div className="flex min-h-[300px] w-full flex-1 items-center justify-center text-muted-foreground">
            <p>{t('noBody')}</p>
          </div>
        )}
        {attachmentSection}
        {showTranslator && message && message.body && (
          <div className="border-t border-border p-4">
            <MessageTranslator
              originalText={
                message.body.text?.trim()
                  ? message.body.text
                  : message.body.html
                    ? htmlToPlainText(message.body.html)
                    : ''
              }
              originalHtml={message.body.html}
            />
          </div>
        )}
        {inlineComposer}
      </div>

      {/* Reply hierarchy */}
      {showReplyActions && !inlineComposer && (
        <div className="mail-panel-muted flex-shrink-0 border-t border-border px-4 py-3 max-md:px-3 max-md:pb-safe-bottom">
          <div className="flex items-center gap-2 max-md:gap-1.5 max-md:justify-between">
            <Button
              variant="default"
              size="sm"
              onClick={onReply}
              className="gap-1.5 px-4 font-medium max-md:min-h-[44px] max-md:flex-1 touch-manipulation"
              aria-label={t('reply')}
            >
              <Reply className="h-4 w-4" />
              <span className="max-md:hidden">{t('reply')}</span>
            </Button>
            {message.to.length + (message.cc?.length || 0) > 1 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={onReplyAll}
                className="gap-1.5 px-3 font-medium max-md:min-h-[44px] max-md:flex-1 touch-manipulation"
                aria-label={t('replyAll')}
              >
                <ReplyAll className="h-4 w-4" />
                <span className="max-md:hidden">{t('replyAll')}</span>
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={onForward}
              className="gap-1.5 px-3 font-medium text-muted-foreground max-md:min-h-[44px] max-md:flex-1 touch-manipulation"
              aria-label={t('forward')}
            >
              <Forward className="h-4 w-4" />
              <span className="max-md:hidden">{t('forward')}</span>
            </Button>
          </div>
        </div>
      )}

      {previewAttachment && (
        <AttachmentPreview
          attachmentId={previewAttachment.id}
          messageId={message.id}
          filename={previewAttachment.filename}
          mime={previewAttachment.mime}
          open={!!previewAttachment}
          onClose={() => setPreviewAttachment(null)}
        />
      )}
    </div>
  );
}
