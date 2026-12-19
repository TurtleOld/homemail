'use client';

import { useState, useEffect, useCallback, useRef, memo, useMemo } from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import type { MessageListItem, Label } from '@/lib/types';
import { formatDate, formatExactDateTime } from '@/lib/utils';
import { useLocaleSettings, type LocaleSettings } from '@/lib/hooks';
import { Star, AlertCircle, Mail } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Skeleton } from '@/components/ui/skeleton';
import { groupMessagesByThread } from '@/lib/thread-utils';
import { ThreadItem } from './thread-item';
import { AttachmentChip } from './attachment-chip';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import Link from 'next/link';

interface MessageListProps {
  messages: MessageListItem[];
  activeMessageId?: string | null;
  selectedIds: Set<string>;
  onSelect: (id: string, multi: boolean) => void;
  onSelectAll: () => void;
  onClearSelection?: () => void;
  onSelectAllInFolder?: () => void;
  isSelectingAllInFolder?: boolean;
  allMessagesSelected?: boolean;
  onMessageClick: (message: MessageListItem) => void;
  getMessageHref?: (message: MessageListItem) => string;
  onMessageDoubleClick?: (message: MessageListItem) => void;
  onToggleStar?: (messageId: string, starred: boolean) => void;
  onLoadMore?: () => void;
  hasMore?: boolean;
  isLoading?: boolean;
  isFetchingMore?: boolean;
  isSearching?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  initialTopMostItemIndex?: number;
  onTopMostItemChange?: (index: number) => void;
  initialScrollOffset?: number;
  onScrollOffsetChange?: (offset: number) => void;
  onDragStart?: (messageId: string) => void;
  conversationView?: boolean;
  density?: 'compact' | 'comfortable' | 'spacious';
  groupBy?: 'none' | 'date' | 'sender';
  toolbarActions?: React.ReactNode;
  folderId?: string;
}

async function getLabels(): Promise<Label[]> {
  const res = await fetch('/api/mail/labels');
  if (!res.ok) {
    throw new Error('Failed to load labels');
  }
  return res.json();
}

export const MessageItem = memo(function MessageItem({
  message,
  index,
  isSelected,
  isActive = false,
  isFocused,
  selectedIds,
  isSelectionMode,
  onSelect,
  onMessageClick,
  messageHref,
  onMessageDoubleClick,
  onToggleStar,
  onDragStart,
  localeSettings,
  labels,
}: {
  message: MessageListItem;
  index: number;
  isSelected: boolean;
  isActive?: boolean;
  isFocused: boolean;
  selectedIds: Set<string>;
  isSelectionMode: boolean;
  onSelect: (id: string, multi: boolean) => void;
  onMessageClick: (message: MessageListItem) => void;
  messageHref?: string;
  onMessageDoubleClick?: (message: MessageListItem) => void;
  onToggleStar?: (messageId: string, starred: boolean) => void;
  onDragStart?: (messageId: string) => void;
  localeSettings: LocaleSettings;
  labels: Label[];
}) {
  const t = useTranslations('messageList');
  const tCommon = useTranslations('common');

  const messageLabels = useMemo(() => {
    if (!message.labels || message.labels.length === 0) return [];
    return labels.filter((label) => message.labels?.includes(label.id));
  }, [message.labels, labels]);

  return (
    <article
      key={message.id}
      data-testid="message-item"
      draggable={!!onDragStart}
      role="article"
      aria-current={isActive || undefined}
      aria-label={t('messageAriaLabel', {
        sender: message.from.name || message.from.email,
        subject: message.subject || tCommon('noSubject'),
      })}
      tabIndex={0}
      onDragStart={(e) => {
        if (onDragStart) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', message.id);
          e.dataTransfer.setData(
            'application/json',
            JSON.stringify({ type: 'message', id: message.id })
          );
          onDragStart(message.id);
          e.currentTarget.style.opacity = '0.5';
        }
      }}
      onDragEnd={(e) => {
        if (onDragStart) {
          document.body.style.cursor = '';
          e.currentTarget.style.opacity = '1';
        }
      }}
      className={cn(
        'group relative flex min-h-message-row cursor-pointer flex-col justify-center gap-1 border-b border-border/70 px-3 py-1.5 transition-[background-color,transform,box-shadow] duration-150 hover:z-[1] hover:mail-hover-surface hover:-translate-y-0.5 hover:shadow-md active:bg-[hsl(var(--surface-hover))] active:translate-y-0 active:shadow-none touch-manipulation focus-visible:z-[1] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary max-md:min-h-16 max-md:py-2',
        message.flags.unread && 'mail-unread-surface',
        isActive && !isSelected && 'bg-[hsl(var(--surface-selected)/0.55)]',
        isSelected && 'mail-selected-surface',
        isFocused && 'z-[1] ring-2 ring-primary/45 ring-inset',
        onDragStart && 'cursor-grab active:cursor-grabbing'
      )}
      onClick={(e) => {
        if (e.shiftKey || e.metaKey || e.ctrlKey) {
          onSelect(message.id, true);
        } else {
          onMessageClick(message);
        }
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (onMessageDoubleClick) {
          onMessageDoubleClick(message);
        }
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onMessageClick(message);
        }
      }}
    >
      <span
        aria-hidden="true"
        className={cn(
          'absolute inset-y-2 left-0 w-0.5 rounded-r transition-transform duration-150',
          isActive
            ? 'scale-y-100 bg-primary'
            : message.flags.unread
              ? 'scale-y-100 bg-[hsl(var(--unread))]'
              : 'scale-y-0 bg-transparent'
        )}
      />

      <div className="flex min-w-0 items-center gap-2">
            <div
              className={cn(
                'flex h-5 w-5 flex-shrink-0 items-center justify-center transition-opacity duration-150',
                isSelected || isSelectionMode
                  ? 'opacity-100'
                  : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
              )}
            >
              <input
                type="checkbox"
                checked={isSelected}
                onChange={(e) => {
                  e.stopPropagation();
                  onSelect(message.id, true);
                }}
                onClick={(e) => e.stopPropagation()}
                className="h-4 w-4 rounded border-[hsl(var(--border-strong))] accent-primary focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
                aria-label={t('selectMessage', { sender: message.from.name || message.from.email })}
              />
            </div>
            <div className="flex w-[3.25rem] flex-shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleStar?.(message.id, !message.flags.starred);
                }}
                className={cn(
                  'flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md transition-colors hover:bg-accent',
                  message.flags.starred
                    ? 'text-[hsl(var(--starred))]'
                    : 'text-muted-foreground/50 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 hover:text-muted-foreground'
                )}
                aria-label={message.flags.starred ? t('unstar') : t('star')}
                title={message.flags.starred ? t('unstar') : t('star')}
              >
                <Star className={cn('h-4 w-4', message.flags.starred && 'fill-current')} strokeWidth={1.8} />
              </button>
              <span
                title={message.flags.important ? t('important') : undefined}
                aria-label={message.flags.important ? t('important') : undefined}
                className={cn('flex-shrink-0', !message.flags.important && 'invisible')}
              >
                <AlertCircle
                  className="h-3.5 w-3.5 text-[hsl(var(--status-warning))]"
                  strokeWidth={1.8}
                />
              </span>
            </div>
            <div className="grid min-w-0 flex-1 grid-cols-[minmax(9rem,14rem)_minmax(0,1fr)_auto] items-center gap-3 max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-2 max-md:gap-y-0.5">
              <span className={cn('min-w-0 truncate font-serif text-sm', message.flags.unread ? 'font-semibold' : 'font-medium')}>
                {message.from.name || message.from.email}
              </span>
              <div className="flex min-w-0 items-baseline gap-1.5 max-md:col-span-2 max-md:row-start-2">
                {messageHref ? (
                  <Link href={messageHref} onClick={(event) => event.stopPropagation()} className={cn('min-w-0 truncate font-serif text-[13.5px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary', message.flags.unread && 'font-semibold')}>
                    {message.subject || tCommon('noSubject')}
                  </Link>
                ) : (
                  <span className={cn('min-w-0 truncate font-serif text-[13.5px]', message.flags.unread && 'font-semibold')}>{message.subject || tCommon('noSubject')}</span>
                )}
                {message.snippet && (
                  <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">
                    <span aria-hidden="true">- </span>{message.snippet}
                  </span>
                )}
                <span className="ml-auto flex flex-shrink-0 items-center gap-1.5" aria-hidden="true">
                  {messageLabels.slice(0, 2).map((label) => (
                    <span key={label.id} className="h-1.5 w-1.5 rounded-full border border-border" style={{ backgroundColor: label.color || 'hsl(var(--primary))' }} title={label.name} />
                  ))}
                </span>
              </div>
              <time
                dateTime={new Date(message.date).toISOString()}
                title={formatExactDateTime(message.date, localeSettings)}
                className="flex-shrink-0 min-w-[4.5rem] text-right font-mono text-[11px] tabular-nums text-muted-foreground max-md:col-start-2 max-md:row-start-1"
              >
                {formatDate(message.date, localeSettings)}
              </time>
            </div>
          </div>
          {message.attachments && message.attachments.length > 0 && (
            <div className="flex min-w-0 flex-wrap items-center gap-1 pl-[4.5rem] max-md:pl-9">
              {message.attachments.map((attachment, i) => (
                <AttachmentChip key={`${attachment.filename}-${i}`} attachment={attachment} />
              ))}
            </div>
          )}
    </article>
  );
});

export function MessageList({
  messages,
  activeMessageId,
  selectedIds,
  onSelect,
  onSelectAll,
  onClearSelection,
  onSelectAllInFolder,
  isSelectingAllInFolder = false,
  allMessagesSelected = false,
  onMessageClick,
  getMessageHref,
  onMessageDoubleClick,
  onToggleStar,
  onLoadMore,
  hasMore,
  isLoading = false,
  isFetchingMore = false,
  isSearching = false,
  error = null,
  onRetry,
  initialTopMostItemIndex = 0,
  onTopMostItemChange,
  initialScrollOffset = 0,
  onScrollOffsetChange,
  onDragStart,
  conversationView = false,
  density = 'comfortable',
  groupBy = 'none',
  toolbarActions,
  folderId,
}: MessageListProps) {
  const conversationScrollRef = useRef<HTMLDivElement>(null);
  const conversationScrollerRef = useRef<HTMLElement | null>(null);
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const t = useTranslations('messageList');
  const localeSettings = useLocaleSettings();
  const { data: labels = [] } = useQuery({
    queryKey: ['labels'],
    queryFn: getLabels,
  });
  const [focusState, setFocusState] = useState<{ folderId: string | undefined; index: number | null }>({
    folderId,
    index: null,
  });
  const focusedIndex = focusState.folderId === folderId ? focusState.index : null;
  const [expandedThreads, setExpandedThreads] = useState<Set<string>>(new Set());
  const setFocusedIndex = useCallback(
    (update: number | null | ((prev: number | null) => number | null)) => {
      setFocusState((prev) => {
        const prevIndex = prev.folderId === folderId ? prev.index : null;
        return {
          folderId,
          index: typeof update === 'function' ? update(prevIndex) : update,
        };
      });
    },
    [folderId]
  );
  const messagesRef = useRef(messages);
  const onMessageClickRef = useRef(onMessageClick);
  const focusedIndexRef = useRef<number | null>(null);

  const tList = useTranslations('messageList');
  const threads = useMemo(
    () => conversationView ? groupMessagesByThread(messages) : null,
    [conversationView, messages]
  );

  useEffect(() => {
    if (!conversationView || !conversationScrollRef.current) return;
    conversationScrollRef.current.scrollTop = initialScrollOffset;
  }, [conversationView, initialScrollOffset, threads?.length]);

  // The virtualized conversation list owns its own scroller, so the saved
  // pixel offset is restored and reported on that element instead.
  useEffect(() => {
    if (!conversationView || process.env.NODE_ENV === 'test') return;
    const scroller = conversationScrollerRef.current;
    if (!scroller) return;
    scroller.scrollTop = initialScrollOffset;
    const handleScroll = () => onScrollOffsetChange?.(scroller.scrollTop);
    scroller.addEventListener('scroll', handleScroll);
    return () => scroller.removeEventListener('scroll', handleScroll);
  }, [conversationView, initialScrollOffset, onScrollOffsetChange, threads?.length]);

  useEffect(() => {
    messagesRef.current = messages;
    onMessageClickRef.current = onMessageClick;
  }, [messages, onMessageClick]);

  useEffect(() => {
    focusedIndexRef.current = focusedIndex;
  }, [focusedIndex]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;

      if (e.key === 'Escape' && selectedIds.size > 0 && onClearSelection) {
        e.preventDefault();
        onClearSelection();
        return;
      }

      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }

      if (
        e.target instanceof HTMLElement &&
        (e.target.isContentEditable ||
          e.target.closest(
            'button, a, summary, details, select, [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="link"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable]:not([contenteditable="false"])'
          ) !== null)
      ) {
        return;
      }

      if (e.key === 'j' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        setFocusedIndex((prev) => {
          const next = prev === null ? 0 : Math.min(prev + 1, messagesRef.current.length - 1);
          return next;
        });
      } else if (e.key === 'k' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        setFocusedIndex((prev) => {
          const next = prev === null ? messagesRef.current.length - 1 : Math.max(prev - 1, 0);
          return next;
        });
      } else if (e.key === 'Enter' || e.key === 'o') {
        if (focusedIndexRef.current !== null && messagesRef.current[focusedIndexRef.current]) {
          e.preventDefault();
          onMessageClickRef.current(messagesRef.current[focusedIndexRef.current]);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClearSelection, selectedIds.size, setFocusedIndex]);

  const groupedMessages = useMemo(() => {
    if (groupBy === 'none') {
      return messages.map((msg, idx) => ({ message: msg, index: idx, groupHeader: null }));
    }

    if (groupBy === 'date') {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const yesterday = new Date(today);
      yesterday.setDate(yesterday.getDate() - 1);
      const thisWeek = new Date(today);
      thisWeek.setDate(thisWeek.getDate() - 7);
      const specialOrder = [tList('groupToday'), tList('groupYesterday'), tList('groupThisWeek')];

      const dateGroups = new Map<
        string,
        {
          specialIndex: number | null;
          monthStart: number;
          messages: Array<{ message: MessageListItem; index: number }>;
        }
      >();

      messages.forEach((msg, idx) => {
        const date = new Date(msg.date);
        let groupKey: string;
        let specialIndex: number | null = null;
        let monthStart = 0;
        if (date >= today) {
          groupKey = tList('groupToday');
          specialIndex = 0;
        } else if (date >= yesterday) {
          groupKey = tList('groupYesterday');
          specialIndex = 1;
        } else if (date >= thisWeek) {
          groupKey = tList('groupThisWeek');
          specialIndex = 2;
        } else {
          const month = date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
          groupKey = month.charAt(0).toUpperCase() + month.slice(1);
          monthStart = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
        }

        if (!dateGroups.has(groupKey)) {
          dateGroups.set(groupKey, { specialIndex, monthStart, messages: [] });
        }
        dateGroups.get(groupKey)!.messages.push({ message: msg, index: idx });
      });

      const firstTime = messages.length > 1 ? new Date(messages[0]!.date).getTime() : 0;
      const lastTime =
        messages.length > 1 ? new Date(messages[messages.length - 1]!.date).getTime() : 0;
      const monthsDescending = firstTime >= lastTime;

      return Array.from(dateGroups.entries())
        .sort(([aKey, a], [bKey, b]) => {
          if (a.specialIndex !== null || b.specialIndex !== null) {
            const aOrder = a.specialIndex ?? specialOrder.indexOf(aKey);
            const bOrder = b.specialIndex ?? specialOrder.indexOf(bKey);
            if (aOrder !== -1 && bOrder !== -1) return aOrder - bOrder;
            if (aOrder !== -1) return -1;
            if (bOrder !== -1) return 1;
          }
          return monthsDescending ? b.monthStart - a.monthStart : a.monthStart - b.monthStart;
        })
        .flatMap(([groupKey, group]) => [
          { message: null, index: -1, groupHeader: groupKey },
          ...group.messages.map((m) => ({ ...m, groupHeader: null })),
        ]);
    }

    if (groupBy === 'sender') {
      const senderMap = new Map<string, Array<{ message: MessageListItem; index: number }>>();

      messages.forEach((msg, idx) => {
        const senderKey = msg.from.name || msg.from.email;
        if (!senderMap.has(senderKey)) {
          senderMap.set(senderKey, []);
        }
        senderMap.get(senderKey)!.push({ message: msg, index: idx });
      });

      return Array.from(senderMap.entries())
        .sort((a, b) => a[0].localeCompare(b[0], 'ru'))
        .flatMap(([senderKey, msgs]) => [
          { message: null, index: -1, groupHeader: senderKey },
          ...msgs.map((m) => ({ ...m, groupHeader: null })),
        ]);
    }

    return messages.map((msg, idx) => ({ message: msg, index: idx, groupHeader: null }));
  }, [messages, groupBy, tList]);

  useEffect(() => {
    if (focusedIndex === null) return;
    const itemIndex = groupedMessages.findIndex(
      (item) => !item.groupHeader && item.index === focusedIndex
    );
    if (itemIndex >= 0) {
      virtuosoRef.current?.scrollIntoView({ index: itemIndex, behavior: 'smooth' });
    }
  }, [focusedIndex, groupedMessages]);

  const renderMessage = useCallback(
    (index: number) => {
      const item = groupedMessages[index];
      if (!item) return null;

      if (item.groupHeader) {
        return (
          <div
            key={`group-${item.groupHeader}`}
            className="mail-panel-muted sticky top-0 z-10 border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground backdrop-blur-sm"
          >
            {item.groupHeader}
          </div>
        );
      }

      const message = item.message;
      if (!message) return null;

      const isSelected = selectedIds.has(message.id);
      const isActive = activeMessageId === message.id;
      const isFocused = focusedIndex === item.index;

      return (
        <MessageItem
          key={message.id}
          message={message}
          index={item.index}
          isSelected={isSelected}
          isActive={isActive}
          isFocused={isFocused}
          selectedIds={selectedIds}
          isSelectionMode={selectedIds.size > 0}
          onSelect={onSelect}
          onMessageClick={onMessageClick}
          messageHref={getMessageHref?.(message)}
          onMessageDoubleClick={onMessageDoubleClick}
          onToggleStar={onToggleStar}
          onDragStart={onDragStart}
          localeSettings={localeSettings}
          labels={labels}
        />
      );
    },
    [
      groupedMessages,
      selectedIds,
      activeMessageId,
      focusedIndex,
      onSelect,
      onMessageClick,
      getMessageHref,
      onMessageDoubleClick,
      onToggleStar,
      onDragStart,
      localeSettings,
      labels,
    ]
  );

  const toggleThreadExpand = useCallback((threadId: string) => {
    setExpandedThreads((prev) => {
      const next = new Set(prev);
      if (next.has(threadId)) {
        next.delete(threadId);
      } else {
        next.add(threadId);
      }
      return next;
    });
  }, []);

  return (
    <div
      id="message-list"
      data-density={density}
      className="mail-panel-surface flex h-full w-full flex-col max-md:border-r-0"
      role="region"
      aria-label={t('regionLabel')}
    >
      <div
        className="mail-panel-muted sticky top-0 z-10 border-b border-border px-3 py-2"
        role="toolbar"
        aria-label={t('toolbarLabel')}
      >
        <div className="flex items-center gap-2 max-md:gap-1">
          <input
            type="checkbox"
            checked={messages.length > 0 && messages.every((m) => selectedIds.has(m.id))}
            onChange={onSelectAll}
            className="ml-1 max-md:ml-0.5 max-md:scale-110 max-md:min-w-[24px] max-md:min-h-[24px] touch-manipulation focus:ring-2 focus:ring-primary focus:ring-offset-2"
            aria-label={t('selectAll')}
            aria-controls="message-list"
          />
          <span
            className="text-sm text-muted-foreground max-md:text-xs"
            aria-live="polite"
            aria-atomic="true"
          >
            {selectedIds.size > 0
              ? t('selectedCount', { count: selectedIds.size })
              : t('totalCount', { count: messages.length })}
          </span>
          {isFetchingMore && (
            <span className="text-xs text-muted-foreground max-md:text-[10px]">
              {t('loadingMore')}
            </span>
          )}
          {toolbarActions && <div className="ml-auto flex min-w-0 items-center">{toolbarActions}</div>}
        </div>
        {onSelectAllInFolder && selectedIds.size > 0 && !allMessagesSelected && hasMore && (
          <div className="mt-2 flex items-center gap-2 px-1 text-xs text-muted-foreground max-md:flex-wrap">
            <span>{t('selectedLoadedHint', { count: selectedIds.size })}</span>
            <button
              type="button"
              onClick={onSelectAllInFolder}
              disabled={isSelectingAllInFolder}
              className="font-medium text-primary hover:underline disabled:opacity-60"
            >
              {isSelectingAllInFolder ? t('selectingAll') : t('selectAllInFolder')}
            </button>
          </div>
        )}
        {allMessagesSelected && (
          <div className="mt-2 px-1 text-xs font-medium text-primary">
            {t('allMessagesSelected', { count: selectedIds.size })}
          </div>
        )}
      </div>
      <div className="flex-1 overflow-hidden">
        {isLoading ? (
          <div className="flex h-full flex-col">
            {Array.from({ length: 5 }).map((_, i) => (
              <div
                key={i}
                className={cn(
                  'flex items-center gap-2.5 border-b border-border/70 px-3',
                  density === 'compact' && 'min-h-12 py-1.5',
                  density === 'comfortable' && 'min-h-16 py-2.5',
                  density === 'spacious' && 'min-h-20 py-3.5'
                )}
              >
                <Skeleton className="h-4 w-4 rounded" />
                <div className="flex-1 space-y-1.5">
                  <div className="flex justify-between gap-3">
                    <Skeleton className="h-3.5 w-2/5" />
                    <Skeleton className="h-3 w-12" />
                  </div>
                  <Skeleton className="h-3 w-4/5" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div
            className="flex h-full items-center justify-center px-6 text-muted-foreground"
            role="alert"
          >
            <div className="max-w-sm text-center">
              <AlertCircle className="mx-auto mb-4 h-10 w-10 text-destructive" />
              <p className="font-medium text-foreground">{t('loadError')}</p>
              <p className="mt-1 text-sm">{t('loadErrorDesc')}</p>
              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="mt-4 min-h-11 rounded-lg border border-border px-4 text-sm font-medium text-foreground transition-colors hover:mail-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  {t('retry')}
                </button>
              )}
            </div>
          </div>
        ) : messages.length === 0 ? (
          <div className="flex h-full items-center justify-center text-muted-foreground">
            <div className="text-center">
              <Mail className="mx-auto h-12 w-12 mb-4 opacity-50" />
              <p>{isSearching ? t('noResults') : t('empty')}</p>
            </div>
          </div>
        ) : conversationView && threads ? (
          process.env.NODE_ENV === 'test' ? (
            <div
              ref={conversationScrollRef}
              className="h-full overflow-auto"
              data-message-list-scroll="conversation"
              onScroll={(event) => onScrollOffsetChange?.(event.currentTarget.scrollTop)}
            >
              {threads.map((thread) => (
                <ThreadItem
                  key={thread.threadId}
                  thread={thread}
                  selectedIds={selectedIds}
                  activeMessageId={activeMessageId}
                  onSelect={onSelect}
                  onMessageClick={onMessageClick}
                  getMessageHref={getMessageHref}
                  onMessageDoubleClick={onMessageDoubleClick}
                  onToggleStar={onToggleStar}
                  onDragStart={onDragStart}
                  isExpanded={expandedThreads.has(thread.threadId)}
                  onToggleExpand={toggleThreadExpand}
                  localeSettings={localeSettings}
                  labels={labels}
                />
              ))}
              {hasMore && onLoadMore && (
                <div className="p-4 text-center">
                  <button
                    onClick={onLoadMore}
                    disabled={isFetchingMore}
                    className="text-sm text-primary hover:underline"
                  >
                    {isFetchingMore ? t('loadingMore') : t('loadMore')}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <Virtuoso
              style={{ height: '100%' }}
              data={threads}
              computeItemKey={(_index, thread) => thread.threadId}
              initialTopMostItemIndex={Math.min(
                initialTopMostItemIndex,
                Math.max(threads.length - 1, 0)
              )}
              scrollerRef={(element) => {
                if (element instanceof HTMLElement) {
                  conversationScrollerRef.current = element;
                }
              }}
              itemContent={(_index, thread) => (
                <ThreadItem
                  thread={thread}
                  selectedIds={selectedIds}
                  activeMessageId={activeMessageId}
                  onSelect={onSelect}
                  onMessageClick={onMessageClick}
                  getMessageHref={getMessageHref}
                  onMessageDoubleClick={onMessageDoubleClick}
                  onToggleStar={onToggleStar}
                  onDragStart={onDragStart}
                  isExpanded={expandedThreads.has(thread.threadId)}
                  onToggleExpand={toggleThreadExpand}
                  localeSettings={localeSettings}
                  labels={labels}
                />
              )}
              endReached={() => {
                if (hasMore && onLoadMore) {
                  onLoadMore();
                }
              }}
            />
          )
        ) : process.env.NODE_ENV === 'test' ? (
          <div>{groupedMessages.map((_, index) => renderMessage(index))}</div>
        ) : (
          <Virtuoso
            ref={virtuosoRef}
            data={groupedMessages}
            totalCount={groupedMessages.length}
            initialTopMostItemIndex={Math.min(
              initialTopMostItemIndex,
              Math.max(groupedMessages.length - 1, 0)
            )}
            rangeChanged={(range) => onTopMostItemChange?.(range.startIndex)}
            itemContent={(index) => {
              const item = groupedMessages[index];
              if (!item) return null;
              if (item.groupHeader) {
                return (
                  <div
                    key={`group-${item.groupHeader}-${index}`}
                    className="sticky top-0 z-10 border-b border-border bg-[hsl(var(--surface-panel-muted)/0.92)] px-3 py-2 text-xs font-medium text-muted-foreground backdrop-blur-sm"
                  >
                    {item.groupHeader}
                  </div>
                );
              }
              const message = item.message;
              if (!message) return null;
              const isSelected = selectedIds.has(message.id);
              const isActive = activeMessageId === message.id;
              const isFocused = focusedIndex === item.index;
              return (
                <MessageItem
                  key={message.id}
                  message={message}
                  index={item.index}
                  isSelected={isSelected}
                  isActive={isActive}
                  isFocused={isFocused}
                  selectedIds={selectedIds}
                  isSelectionMode={selectedIds.size > 0}
                  onSelect={onSelect}
                  onMessageClick={onMessageClick}
                  messageHref={getMessageHref?.(message)}
                  onMessageDoubleClick={onMessageDoubleClick}
                  onToggleStar={onToggleStar}
                  onDragStart={onDragStart}
                  localeSettings={localeSettings}
                  labels={labels}
                />
              );
            }}
            endReached={() => {
              if (hasMore && onLoadMore) {
                onLoadMore();
              }
            }}
            style={{ height: '100%' }}
          />
        )}
      </div>
    </div>
  );
}
