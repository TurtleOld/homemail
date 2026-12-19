'use client';

import { useEffect, useLayoutEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import dynamic from 'next/dynamic';
import { useQuery, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { Sidebar } from '@/components/sidebar';
import { ScheduledSendPanel } from '@/components/scheduled-send-panel';
import { MessageList } from '@/components/message-list';
import { MessageViewer } from '@/components/message-viewer';
import { ConversationReader } from '@/components/conversation-reader';
import { QuickFilters } from '@/components/quick-filters';
import { SearchBar } from '@/components/search-bar';
import { AccountMenu } from '@/components/account-menu';
import type {
  Folder,
  Account,
  MessageListItem,
  MessageDetail,
  MessageThreadDetail,
  Draft,
  DraftAttachment,
  QuickFilterType,
  FilterGroup,
  Label,
  MailboxQuota,
} from '@/lib/types';
import { redirectToLoginAfterReauthorization } from '@/lib/realtime-reauth';
import { draftFromMessageDetail, isDraftMessage } from '@/lib/draft-message';
import { Button } from '@/components/ui/button';
import {
  Trash2,
  Star,
  Mail,
  MailOpen,
  FileText,
  X,
  Menu,
  ArrowLeft,
  Folder as FolderIcon,
  Inbox,
  Send,
  AlertTriangle,
  AlertCircle,
  WifiOff,
  Archive,
  MessageSquare,
  FileDown,
  MoreHorizontal,
  Tag,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from 'sonner';
import { FilterQueryParser } from '@/lib/filter-parser';
import { useMailSearchUrl } from '@/lib/use-mail-search-url';
import { useSwipeable } from 'react-swipeable';
import { useHotkeys } from 'react-hotkeys-hook';
import {
  activeHotkeyKeys,
  DEFAULT_HOTKEYS,
  fetchHotkeys,
  type CustomHotkey,
} from '@/lib/hotkeys';
import { getMailViewport } from '@/lib/mail-responsive';
import { getLocalizedFolderName } from '@/lib/folder-name';
import { MAX_BULK_EXPORT_IDS, MAX_BULK_MESSAGE_IDS } from '@/lib/mail-request-limits';
import {
  MAX_INLINE_IMAGE_BYTES,
  isAllowedInlineImageMime,
  normalizeInlineContentId,
} from '@/lib/inline-images';
import { saveResponseBody } from '@/lib/save-response';
import { cn, parseEmailList } from '@/lib/utils';
import type { MinimizedDraft, SavedDraftTab } from '@/components/compose';
import {
  appendMessageSearchParams,
  buildMailListHref,
  buildMailMessageHref,
  parseMailListUrlState,
  type MailListUrlState,
} from '@/lib/mail-url-state';
import {
  readMailScrollOffset,
  readMailScrollPosition,
  writeMailScrollOffset,
  writeMailScrollPosition,
} from '@/lib/mail-scroll-state';

const SYSTEM_FOLDER_ROLES = new Set(['inbox', 'sent', 'drafts', 'trash', 'spam', 'junk', 'archive']);

/**
 * Collects the image references a message HTML makes visible.
 *
 * Args:
 *   html: Protected message body HTML.
 *
 * Returns:
 *   Content ids and attachment ids referenced by the body images.
 */
function imageReferencesFromHtml(html: string): {
  contentIds: Set<string>;
  attachmentIds: Set<string>;
} {
  const contentIds = new Set<string>();
  const attachmentIds = new Set<string>();
  for (const match of html.matchAll(/\bcid:([^\s"'<>)]+)/gi)) {
    const raw = match[1]!;
    try {
      contentIds.add(normalizeInlineContentId(decodeURIComponent(raw)));
    } catch {
      contentIds.add(normalizeInlineContentId(raw));
    }
  }
  for (const match of html.matchAll(
    /\/api\/mail\/resources\/image\/([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+/g
  )) {
    try {
      const encoded = match[1]!;
      const padded = encoded
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(Math.ceil(encoded.length / 4) * 4, '=');
      const payload = JSON.parse(atob(padded)) as {
        kind?: string;
        contentId?: string;
        attachmentId?: string;
      };
      if (payload?.kind === 'cid') {
        if (typeof payload.contentId === 'string') {
          contentIds.add(normalizeInlineContentId(payload.contentId));
        }
        if (typeof payload.attachmentId === 'string') {
          attachmentIds.add(payload.attachmentId);
        }
      }
    } catch {
      // Malformed preview tokens are simply skipped.
    }
  }
  return { contentIds, attachmentIds };
}

/**
 * Loads a message's visible images as composer attachments with their content.
 *
 * Args:
 *   message: Source message being replied to or forwarded.
 *
 * Returns:
 *   Loaded attachments and how many images could not be downloaded.
 */
async function loadInlineAttachmentsForComposer(
  message: MessageDetail
): Promise<{ attachments: DraftAttachment[]; failedCount: number }> {
  const html = message.body.html ?? '';
  const { contentIds, attachmentIds } = imageReferencesFromHtml(html);
  const candidates = (message.attachments ?? []).filter((attachment) => {
    if (!attachment.contentId) return false;
    if (!isAllowedInlineImageMime(attachment.mime)) return false;
    if (attachment.size > MAX_INLINE_IMAGE_BYTES) return false;
    if (attachment.disposition === 'inline') return true;
    return (
      contentIds.has(normalizeInlineContentId(attachment.contentId)) ||
      attachmentIds.has(attachment.id)
    );
  });
  let failedCount = 0;
  const loaded = await Promise.all(
    candidates.map(async (attachment): Promise<DraftAttachment | null> => {
      try {
        const res = await fetch(
          `/api/mail/attachments/${encodeURIComponent(attachment.id)}/download?messageId=${encodeURIComponent(message.id)}`
        );
        if (!res.ok) {
          failedCount += 1;
          return null;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        let binary = '';
        for (const byte of bytes) binary += String.fromCharCode(byte);
        return {
          filename: attachment.filename,
          mime: attachment.mime,
          size: attachment.size,
          data: btoa(binary),
          disposition: 'inline' as const,
          contentId: attachment.contentId!,
        };
      } catch (error) {
        failedCount += 1;
        console.error('Failed to load inline attachment for composer:', error);
        return null;
      }
    })
  );
  return {
    attachments: loaded.filter(
      (attachment): attachment is DraftAttachment => attachment !== null
    ),
    failedCount,
  };
}

interface Signature {
  id: string;
  name: string;
  content: string;
  isDefault?: boolean;
  context?: 'work' | 'personal' | 'autoReply' | 'general';
}

interface UserSettings {
  signature?: string;
  signatures?: Signature[];
  theme: 'light' | 'dark' | 'system';
  ui?: {
    density: 'compact' | 'comfortable' | 'spacious';
    messagesPerPage: number;
    sortBy: 'date' | 'from' | 'subject' | 'size';
    sortOrder: 'asc' | 'desc';
    groupBy: 'none' | 'date' | 'sender';
  };
  notifications?: {
    enabled?: boolean;
    browser?: boolean;
    onlyImportant?: boolean;
    sound?: boolean;
  };
  aliases?: Array<{ id: string; email: string; name?: string }>;
  undoSendSeconds?: number;
}

interface ServerStatus {
  smtp: 'up' | 'down' | 'unknown';
  imapJmap: 'up' | 'down' | 'unknown';
  updatedAt: string;
}

const Compose = dynamic(() => import('@/components/compose').then((mod) => mod.Compose), {
  ssr: false,
  loading: () => null,
});

export default function MailLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const params = useParams();
  const searchParams = useSearchParams();
  const locale = params.locale as string;
  const t = useTranslations('layout');
  const tCommon = useTranslations('common');
  const tFolderRoles = useTranslations('folderRoles');
  const searchParamsValue = searchParams.toString();
  const initialUrlState = useMemo(
    () => parseMailListUrlState(new URLSearchParams(searchParamsValue)),
    [searchParamsValue]
  );
  const routeMessageId = typeof params.messageId === 'string' ? params.messageId : null;

  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(
    () => initialUrlState.folderId || 'inbox'
  );
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(routeMessageId);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [allMessagesSelected, setAllMessagesSelected] = useState(false);
  const [isSelectingAllInFolder, setIsSelectingAllInFolder] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [replyTo, setReplyTo] = useState<{
    subject: string;
    from: { email: string; name?: string };
    body: string;
    recipients?: string[];
    inReplyTo?: string;
    references?: string[];
    attachments?: DraftAttachment[];
  } | null>(null);
  const [forwardFrom, setForwardFrom] = useState<{
    subject: string;
    body: string;
    attachments?: DraftAttachment[];
  } | null>(null);
  const [composerMode, setComposerMode] = useState<'floating' | 'inline'>('floating');
  const [quickFilter, setQuickFilter] = useState<QuickFilterType | undefined>(
    () => initialUrlState.quickFilter
  );
  const [filterGroup, setFilterGroup] = useState<FilterGroup | undefined>();
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const [minimizedDrafts, setMinimizedDrafts] = useState<MinimizedDraft[]>([]);
  const [activeDraftTabId, setActiveDraftTabId] = useState<string | null>(null);
  const [loadedDraft, setLoadedDraft] = useState<Draft | null>(null);
  const composeRequestIdRef = useRef(0);
  const openingDraftIdRef = useRef<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [scheduledOpen, setScheduledOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [isTablet, setIsTablet] = useState(false);
  const [isOnline, setIsOnline] = useState(true);
  const listScrollPositionsRef = useRef(new Map<string, number>());
  const [conversationView, setConversationView] = useState(
    () => initialUrlState.presentation === 'conversation'
  );
  const searchListState = useMemo(() => ({
    folderId: selectedFolderId || undefined,
    quickFilter,
    presentation: conversationView ? ('conversation' as const) : ('flat' as const),
  }), [selectedFolderId, quickFilter, conversationView]);
  const { searchQuery, setSearchQuery, debouncedSearch } = useMailSearchUrl({
    searchParamsValue,
    initialSearch: initialUrlState.search,
    listState: searchListState,
    locale,
    selectedMessageId,
    router,
  });
  const queryClient = useQueryClient();

  useLayoutEffect(() => {
    composeRequestIdRef.current += 1;
    setSelectedMessageId(routeMessageId);
  }, [routeMessageId]);

  useEffect(() => {
    const next = parseMailListUrlState(new URLSearchParams(searchParamsValue));
    setSelectedFolderId(next.folderId || 'inbox');
    setQuickFilter(next.quickFilter);
    setConversationView(next.presentation === 'conversation');
  }, [searchParamsValue]);

  useEffect(() => {
    const checkViewport = () => {
      const viewport = getMailViewport(window.innerWidth);
      setIsMobile(viewport === 'mobile');
      setIsTablet(viewport === 'tablet');
      if (viewport === 'desktop') {
        setSidebarOpen(false);
      }
    };
    checkViewport();
    window.addEventListener('resize', checkViewport);
    return () => window.removeEventListener('resize', checkViewport);
  }, []);

  useEffect(() => {
    const updateConnectionState = () => setIsOnline(window.navigator.onLine);
    updateConnectionState();
    window.addEventListener('online', updateConnectionState);
    window.addEventListener('offline', updateConnectionState);
    return () => {
      window.removeEventListener('online', updateConnectionState);
      window.removeEventListener('offline', updateConnectionState);
    };
  }, []);

  const { data: settings } = useQuery<UserSettings>({
    queryKey: ['settings'],
    queryFn: async () => {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (res.status === 401) {
        router.push(`/${locale}/login?redirect=/${locale}/mail`);
        throw new Error('Unauthorized');
      }
      if (!res.ok) throw new Error('Failed to fetch settings');
      return res.json();
    },
    retry: (failureCount, error) => {
      if (error instanceof Error && error.message === 'Unauthorized') return false;
      return failureCount < 2;
    },
    staleTime: 60 * 1000,
  });

  const { data: labels = [] } = useQuery<Label[]>({
    queryKey: ['labels'],
    queryFn: async () => {
      const res = await fetch('/api/mail/labels');
      if (!res.ok) throw new Error('Failed to load labels');
      return res.json();
    },
  });

  const { data: hotkeys } = useQuery<CustomHotkey[]>({
    queryKey: ['hotkeys'],
    queryFn: fetchHotkeys,
    staleTime: 60 * 1000,
  });

  useEffect(() => {
    if (
      'Notification' in window &&
      Notification.permission === 'default' &&
      settings?.notifications?.browser
    ) {
      Notification.requestPermission();
    }
  }, [settings?.notifications?.browser]);

  const { data: account } = useQuery<Account>({
    queryKey: ['account'],
    queryFn: async () => {
      const res = await fetch('/api/auth/me');
      if (res.status === 401) {
        router.push(`/${locale}/login?redirect=/${locale}/mail`);
        throw new Error('Unauthorized');
      }
      if (!res.ok) throw new Error('Failed to fetch account');
      return res.json();
    },
    retry: (failureCount, error) => {
      if (error instanceof Error && error.message === 'Unauthorized') return false;
      return failureCount < 2;
    },
  });

  const { data: folders = [], isPending: isFoldersPending, refetch: refetchFolders } = useQuery<Folder[]>({
    queryKey: ['folders'],
    queryFn: async () => {
      const res = await fetch('/api/mail/folders');
      if (res.status === 401) {
        router.push(`/${locale}/login?redirect=/${locale}/mail`);
        throw new Error('Unauthorized');
      }
      if (!res.ok) throw new Error('Failed to fetch folders');
      return res.json();
    },
    retry: (failureCount, error) => {
      if (error instanceof Error && error.message === 'Unauthorized') return false;
      return failureCount < 2;
    },
    refetchInterval: realtimeConnected ? 30000 : 10000,
    refetchOnWindowFocus: true,
    staleTime: 5000,
  });

  const { data: mailboxQuota = null } = useQuery<MailboxQuota | null>({
    queryKey: ['mail-quota'],
    queryFn: async () => {
      const res = await fetch('/api/mail/quota');
      if (!res.ok) return null;
      const data = await res.json();
      if (
        !data ||
        typeof data !== 'object' ||
        typeof data.used !== 'number' ||
        typeof data.hardLimit !== 'number'
      ) {
        return null;
      }
      return data as MailboxQuota;
    },
    retry: false,
    staleTime: 60000,
  });

  const { data: serverStatus, isError: isServerStatusError } = useQuery<ServerStatus>({
    queryKey: ['server-status'],
    queryFn: async () => {
      const res = await fetch('/api/mail/status');
      if (!res.ok) throw new Error('Failed to load server status');
      return res.json();
    },
    staleTime: 15000,
    refetchInterval: 30000,
  });

  const hasConnectionProblem = isServerStatusError || serverStatus?.imapJmap === 'down';

  useEffect(() => {
    if (!folders.length) return;

    const inboxFolder = folders.find((folder) => folder.role === 'inbox');
    if (!inboxFolder) return;

    setSelectedFolderId((current) => {
      if (!current || current === 'inbox') {
        return inboxFolder.id;
      }

      const exists = folders.some((folder) => folder.id === current);
      return exists ? current : inboxFolder.id;
    });
  }, [folders]);

  const selectedFolderIsRole = SYSTEM_FOLDER_ROLES.has(selectedFolderId ?? '');
  const selectedRoleFolder = selectedFolderIsRole
    ? folders.find(
        (folder) =>
          folder.role === selectedFolderId ||
          (selectedFolderId === 'junk' && folder.role === 'spam')
      )
    : undefined;
  // The folder list is what maps a role onto a mailbox id; without it the
  // listing would make the provider resolve the role with an extra request.
  const messagesFolderId = selectedFolderIsRole
    ? selectedRoleFolder?.id ?? (isFoldersPending ? undefined : selectedFolderId)
    : selectedFolderId;

  const {
    data: messagesData,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isLoading: isMessagesLoading,
    isError: isMessagesError,
    error: messagesError,
    refetch: refetchMessages,
  } = useInfiniteQuery<{
    messages: MessageListItem[];
    nextCursor?: string;
  }>({
    queryKey: [
      'messages',
      messagesFolderId,
      debouncedSearch,
      quickFilter,
      filterGroup,
      settings?.ui?.messagesPerPage,
    ],
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams();
      params.set('folderId', messagesFolderId || 'inbox');
      if (pageParam && typeof pageParam === 'string') {
        params.set('cursor', pageParam);
      }
      const uiSettings = settings?.ui;
      if (uiSettings?.messagesPerPage) {
        params.set('limit', uiSettings.messagesPerPage.toString());
      }
      appendMessageSearchParams(params, debouncedSearch, quickFilter, filterGroup);
      const res = await fetch(`/api/mail/messages?${params}`);
      if (res.status === 401) {
        router.push(`/${locale}/login?redirect=/${locale}/mail`);
        throw new Error('Unauthorized');
      }
      if (!res.ok) throw new Error('Failed to fetch messages');
      return res.json();
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: !!messagesFolderId,
    initialPageParam: undefined,
    refetchInterval: realtimeConnected ? false : 10000,
    refetchOnWindowFocus: !realtimeConnected,
    retry: (failureCount, error) => {
      if (error instanceof Error && error.message === 'Unauthorized') return false;
      return failureCount < 2;
    },
  });

  const uiSettings = useMemo(() => {
    return (
      settings?.ui || {
        sortBy: 'date' as const,
        sortOrder: 'desc' as const,
        groupBy: 'none' as const,
      }
    );
  }, [settings?.ui]);

  const messages = useMemo(() => {
    let allMessages = messagesData?.pages.flatMap((p) => p.messages) || [];

    allMessages = allMessages.map((msg) => ({
      ...msg,
      date: msg.date instanceof Date ? msg.date : new Date(msg.date),
    }));

    allMessages.sort((a, b) => {
      let comparison = 0;
      switch (uiSettings.sortBy) {
        case 'date': {
          const aDate = a.date instanceof Date ? a.date : new Date(a.date);
          const bDate = b.date instanceof Date ? b.date : new Date(b.date);
          comparison = aDate.getTime() - bDate.getTime();
          break;
        }
        case 'from':
          comparison = (a.from.name || a.from.email).localeCompare(
            b.from.name || b.from.email,
            locale
          );
          break;
        case 'subject':
          comparison = (a.subject || '').localeCompare(b.subject || '', locale);
          break;
        case 'size':
          comparison = a.size - b.size;
          break;
      }
      return uiSettings.sortOrder === 'asc' ? comparison : -comparison;
    });

    return allMessages;
  }, [messagesData, uiSettings, locale]);

  const listScopeKey = useMemo(
    () =>
      JSON.stringify({
        folder: selectedFolderId,
        search: debouncedSearch,
        quickFilter,
        filterGroup,
      }),
    [selectedFolderId, debouncedSearch, quickFilter, filterGroup]
  );

  const currentMailUrlState = useMemo<MailListUrlState>(() => ({
    folderId: selectedFolderId || undefined,
    search: searchQuery,
    quickFilter,
    presentation: conversationView ? 'conversation' : 'flat',
  }), [selectedFolderId, searchQuery, quickFilter, conversationView]);

  const navigateToList = useCallback((state: MailListUrlState = currentMailUrlState) => {
    composeRequestIdRef.current += 1;
    setSelectedMessageId(null);
    setSelectedIds(new Set());
    router.push(buildMailListHref(locale, state));
  }, [currentMailUrlState, locale, router]);

  const navigateToMessage = useCallback((messageId: string) => {
    composeRequestIdRef.current += 1;
    setSelectedMessageId(messageId);
    router.push(buildMailMessageHref(locale, messageId, currentMailUrlState));
  }, [currentMailUrlState, locale, router]);

  useEffect(() => {
    setSelectedIds(new Set());
    setAllMessagesSelected(false);
  }, [selectedFolderId, debouncedSearch, quickFilter, filterGroup]);

  const {
    data: selectedMessage,
    isLoading: isMessageLoading,
    error: messageError,
  } = useQuery<MessageDetail>({
    queryKey: ['message', selectedMessageId],
    queryFn: async () => {
      if (!selectedMessageId) return null;
      const res = await fetch(`/api/mail/messages/${selectedMessageId}`);
      if (res.status === 401) {
        router.push(`/${locale}/login?redirect=/${locale}/mail`);
        throw new Error('Unauthorized');
      }
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({ error: 'Failed to fetch message' }));
        throw new Error(errorData.error || 'Failed to fetch message');
      }
      const data = await res.json();
      if (!data || !data.id) throw new Error('Invalid message data received');
      return data;
    },
    enabled: !!selectedMessageId,
    retry: (failureCount, error) => {
      if (error instanceof Error && error.message === 'Unauthorized') return false;
      return failureCount < 2;
    },
  });

  const { data: selectedThread } = useQuery<MessageThreadDetail>({
    queryKey: ['mail-thread', selectedMessage?.threadId],
    queryFn: async () => {
      if (!selectedMessage?.threadId) return null;
      const res = await fetch(`/api/mail/threads/${encodeURIComponent(selectedMessage.threadId)}`);
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({ error: 'Failed to fetch thread' }));
        throw new Error(errorData.error || 'Failed to fetch thread');
      }
      return res.json();
    },
    enabled: conversationView && !!selectedMessage?.threadId,
    retry: 1,
  });

  const errorShownRef = useRef<string | null>(null);

  useEffect(() => {
    if (messageError && messageError instanceof Error) {
      const errorKey = `${selectedMessageId}-${messageError.message}`;
      if (errorShownRef.current !== errorKey && messageError.message !== 'Unauthorized') {
        errorShownRef.current = errorKey;
        toast.error(t('loadError') + ': ' + messageError.message);
      }
    } else if (!messageError) {
      errorShownRef.current = null;
    }
  }, [messageError, selectedMessageId, t]);

  const settingsRef = useRef(settings);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const tRef = useRef(t);
  const tCommonRef = useRef(tCommon);
  useEffect(() => {
    tRef.current = t;
    tCommonRef.current = tCommon;
  }, [t, tCommon]);

  useEffect(() => {
    let eventSource: EventSource | null = null;
    let reconnectTimeout: NodeJS.Timeout | null = null;
    let invalidateTimeout: NodeJS.Timeout | null = null;
    let lastInvalidateTime = 0;
    let reconnectAttempts = 0;
    const maxReconnectAttempts = 5;
    const baseReconnectDelay = 1000;

    const connect = () => {
      if (eventSource) eventSource.close();

      eventSource = new EventSource('/api/mail/realtime');

      eventSource.addEventListener('connected', () => {
        reconnectAttempts = 0;
        setRealtimeConnected(true);
      });

      eventSource.addEventListener('message.new', async (event: MessageEvent) => {
        queryClient.invalidateQueries({ queryKey: ['messages'] });
        queryClient.invalidateQueries({ queryKey: ['folders'] });
        refetchFolders();

        const currentSettings = settingsRef.current;
        const notificationsEnabled = currentSettings?.notifications?.enabled !== false;
        const browserNotifications = currentSettings?.notifications?.browser !== false;
        const onlyImportant = currentSettings?.notifications?.onlyImportant === true;

        if (
          notificationsEnabled &&
          browserNotifications &&
          'Notification' in window &&
          Notification.permission === 'granted'
        ) {
          try {
            const data = JSON.parse(event.data);
            const messageId = data.messageId || data.id;
            if (messageId) {
              const res = await fetch(`/api/mail/messages/${encodeURIComponent(messageId)}`);
              if (res.ok) {
                const message = await res.json();
                if (message && (!onlyImportant || message.flags?.important)) {
                  const notification = new Notification(tRef.current('notificationTitle'), {
                    body: tRef.current('notificationBody', {
                      sender:
                        message.from?.name || message.from?.email || tCommonRef.current('unknown'),
                      subject: message.subject || tCommonRef.current('noSubject'),
                    }),
                    icon: '/icons/mail-icon.png',
                    tag: message.id,
                    requireInteraction: false,
                  });
                  notification.onclick = () => {
                    window.focus();
                    notification.close();
                  };
                }
              }
            }
          } catch (error) {
            console.error('Error showing notification:', error);
          }
        }
      });

      eventSource.addEventListener('mailbox.counts', () => {
        queryClient.invalidateQueries({ queryKey: ['folders'] });
        refetchFolders();
      });

      eventSource.addEventListener('message.updated', () => {
        queryClient.invalidateQueries({ queryKey: ['messages'] });
        queryClient.invalidateQueries({ queryKey: ['folders'] });
        queryClient.invalidateQueries({ queryKey: ['message'] });
        queryClient.invalidateQueries({ queryKey: ['mail-thread'] });
        queryClient.invalidateQueries({ queryKey: ['thread'] });
        refetchFolders();
      });

      eventSource.addEventListener('ping', () => {});

      eventSource.addEventListener('oauth.reauthorization_required', () => {
        setRealtimeConnected(false);
        eventSource?.close();
        void redirectToLoginAfterReauthorization(locale);
      });

      eventSource.onerror = () => {
        setRealtimeConnected(false);
        if (eventSource?.readyState === EventSource.CLOSED) {
          if (reconnectAttempts < maxReconnectAttempts) {
            const delay = baseReconnectDelay * Math.pow(2, reconnectAttempts);
            reconnectAttempts++;
            if (reconnectTimeout) clearTimeout(reconnectTimeout);
            reconnectTimeout = setTimeout(() => {
              reconnectTimeout = null;
              connect();
            }, delay);
          }
        }
      };
    };

    const handleOnline = () => {
      if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
      }
      reconnectAttempts = 0;
      connect();
    };

    connect();
    window.addEventListener('online', handleOnline);

    return () => {
      window.removeEventListener('online', handleOnline);
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      if (invalidateTimeout) clearTimeout(invalidateTimeout);
      if (eventSource) eventSource.close();
      setRealtimeConnected(false);
    };
  }, [queryClient, locale]);

  const updateMessageInList = useCallback(
    (messageId: string, updater: (message: MessageListItem) => MessageListItem | null) => {
      queryClient.setQueriesData({ queryKey: ['messages'] }, (oldData) => {
        if (!oldData || typeof oldData !== 'object') return oldData;
        const data = oldData as {
          pages: { messages: MessageListItem[]; nextCursor?: string }[];
          pageParams: unknown[];
        };
        const pages = data.pages.map((page) => ({
          ...page,
          messages: page.messages
            .map((message) => (message.id === messageId ? updater(message) : message))
            .filter((message): message is MessageListItem => message !== null),
        }));
        return { ...data, pages };
      });
    },
    [queryClient]
  );

  const updateMessageDetail = useCallback(
    (messageId: string, updater: (message: MessageDetail) => MessageDetail) => {
      queryClient.setQueryData(['message', messageId], (oldData) => {
        if (!oldData) return oldData;
        return updater(oldData as MessageDetail);
      });
    },
    [queryClient]
  );

  const updateFolderCount = useCallback(
    (folderId: string, delta: number) => {
      queryClient.setQueryData<Folder[]>(['folders'], (oldFolders) => {
        if (!oldFolders) return oldFolders;
        return oldFolders.map((folder) =>
          folder.id === folderId
            ? { ...folder, unreadCount: Math.max(0, folder.unreadCount + delta) }
            : folder
        );
      });
    },
    [queryClient]
  );

  const handleBulkAction = async (
    action: string,
    payload?: { folderId?: string; sourceFolderId?: string },
    messageIds: ReadonlySet<string> = selectedIds
  ): Promise<boolean> => {
    if (messageIds.size === 0) {
      toast.error(t('selectMessages'));
      return false;
    }

    const ids = Array.from(messageIds);
    // A delete has to know where it came from: one started inside the trash
    // empties it, one started elsewhere may only move messages into it. A move
    // needs the source folder too to patch the destination and removal atomically.
    const requestPayload =
      (action === 'delete' || action === 'move' || action === 'spam' || action === 'notSpam') &&
      !payload?.sourceFolderId
        ? { ...payload, sourceFolderId: selectedFolderId }
        : payload;
    let applied = 0;
    let failure: 'error' | 'archive' | 'spam' | null = null;

    try {
      // Select-all can span more messages than one request may carry, so the
      // action is applied in batches instead of being refused.
      for (let index = 0; index < ids.length; index += MAX_BULK_MESSAGE_IDS) {
        const batch = ids.slice(index, index + MAX_BULK_MESSAGE_IDS);
        const res = await fetch('/api/mail/messages/bulk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: batch, action, payload: requestPayload }),
        });

        if (!res.ok) {
          const errorData: { code?: string } | null = await res.json().catch(() => null);
          failure =
            errorData?.code === 'archive_folder_unavailable'
              ? 'archive'
              : errorData?.code === 'spam_folder_unavailable'
                ? 'spam'
                : 'error';
          break;
        }

        applied += batch.length;
        // Applied batches leave the selection, so a retry cannot act on them
        // twice.
        if (messageIds === selectedIds) {
          setSelectedIds((current) => {
            const next = new Set(current);
            for (const id of batch) next.delete(id);
            return next;
          });
        }
      }

      if (failure) {
        if (applied > 0) {
          toast.error(t('actionPartiallyApplied', { applied, total: ids.length }));
        } else {
          toast.error(
            failure === 'archive'
              ? t('archiveFolderUnavailable')
              : failure === 'spam'
                ? t('spamFolderUnavailable')
                : t('actionError')
          );
        }
        return false;
      }

      toast.success(t('actionSuccess'));
      if (messageIds === selectedIds) {
        setAllMessagesSelected(false);
        setSelectedIds(new Set());
      }

      return true;
    } catch (error) {
      toast.error(applied > 0 ? t('actionPartiallyApplied', { applied, total: ids.length }) : t('connectionError'));
      return false;
    } finally {
      // A failed batch can follow applied ones, so the lists are refreshed on
      // every outcome instead of only when the whole action succeeded.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['messages'] }),
        queryClient.invalidateQueries({ queryKey: ['folders'] }),
        ...(action === 'delete'
          ? [queryClient.invalidateQueries({ queryKey: ['mail-quota'] })]
          : []),
      ]);
      refetchFolders();
    }
  };

  const handleMoveMessage = async (messageId: string, folderId: string) => {
    try {
      const res = await fetch('/api/mail/messages/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: [messageId],
          action: 'move',
          payload: { folderId, sourceFolderId: selectedFolderId },
        }),
      });

      if (!res.ok) {
        toast.error(t('moveError'));
        return;
      }

      toast.success(t('moveSuccess'));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['messages'] }),
        queryClient.invalidateQueries({ queryKey: ['folders'] }),
      ]);
      refetchFolders();
    } catch (error) {
      toast.error(t('connectionError'));
    }
  };

  const handleBulkExport = async () => {
    if (selectedIds.size === 0) {
      toast.error(t('selectForExport'));
      return;
    }

    if (selectedIds.size > MAX_BULK_EXPORT_IDS) {
      toast.error(t('exportTooMany', { count: MAX_BULK_EXPORT_IDS }));
      return;
    }

    try {
      const res = await fetch('/api/mail/messages/bulk/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIds: Array.from(selectedIds), format: 'zip' }),
      });

      if (!res.ok) {
        toast.error(t('exportError'));
        return;
      }

      const exported = Number(res.headers.get('x-exported-count') ?? selectedIds.size);

      await saveResponseBody(res, `messages_export_${Date.now()}.zip`);

      toast.success(
        t('exportSuccess', { count: Number.isFinite(exported) ? exported : selectedIds.size })
      );
    } catch (error) {
      toast.error(t('exportErrorGeneric'));
    }
  };

  const handleBulkLabel = async (labelId: string) => {
    const selectedMessages = messages.filter((message) => selectedIds.has(message.id));
    if (selectedMessages.length === 0 || allMessagesSelected) {
      toast.error(t('labelsLoadedOnly'));
      return;
    }

    const shouldRemove = selectedMessages.every((message) => message.labels?.includes(labelId));

    try {
      const change = shouldRemove
        ? { removeLabelIds: [labelId] }
        : { addLabelIds: [labelId] };
      const results = await Promise.all(
        selectedMessages.map((message) =>
          fetch(`/api/mail/messages/${message.id}/labels`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(change),
          }),
        ),
      );

      if (results.some((result) => !result.ok)) {
        toast.error(t('labelsUpdateError'));
        return;
      }

      await queryClient.invalidateQueries({ queryKey: ['messages'] });
      await queryClient.invalidateQueries({ queryKey: ['message'] });
      await queryClient.invalidateQueries({ queryKey: ['mail-thread'] });
      toast.success(t('labelsUpdated'));
    } catch {
      toast.error(t('labelsUpdateError'));
    }
  };

  const handleSelectAllInFolder = useCallback(async () => {
    if (!selectedFolderId || isSelectingAllInFolder) return;

    setIsSelectingAllInFolder(true);

    try {
      const params = new URLSearchParams();
      params.set('folderId', selectedFolderId);

      appendMessageSearchParams(params, debouncedSearch, quickFilter, filterGroup);

      const res = await fetch(`/api/mail/messages/selection?${params.toString()}`);
      if (!res.ok) {
        toast.error(t('actionError'));
        return;
      }

      const data = (await res.json()) as { ids: string[]; total: number };
      setSelectedIds(new Set(data.ids));
      setAllMessagesSelected(true);
      toast.success(t('selected', { count: data.total }));
    } catch {
      toast.error(t('connectionError'));
    } finally {
      setIsSelectingAllInFolder(false);
    }
  }, [selectedFolderId, isSelectingAllInFolder, debouncedSearch, quickFilter, filterGroup, t]);

  const replyThreading = (message: MessageDetail) => ({
    inReplyTo: message.messageId,
    references: message.messageId
      ? [...(message.references ?? []), message.messageId]
      : message.references,
  });

  const loadInlineAttachments = (message: MessageDetail) =>
    message.attachments?.length
      ? loadInlineAttachmentsForComposer(message)
      : Promise.resolve<{ attachments: DraftAttachment[]; failedCount: number }>({
          attachments: [],
          failedCount: 0,
        });

  const handleReply = async () => {
    if (!selectedMessage) return;
    const message = selectedMessage;
    const requestId = ++composeRequestIdRef.current;
    const { attachments, failedCount } = await loadInlineAttachments(message);
    if (requestId !== composeRequestIdRef.current) return;
    if (failedCount > 0) toast.warning(t('inlineAttachmentsLoadError'));
    const replyRecipient = message.replyTo?.[0] || message.from;
    setReplyTo({
      subject: message.subject,
      from: replyRecipient,
      body: message.body.html || message.body.text || '',
      attachments,
      ...replyThreading(message),
    });
    setForwardFrom(null);
    setLoadedDraft(null);
    setActiveDraftTabId(null);
    setComposerMode('inline');
    setComposeOpen(true);
  };

  const handleReplyAll = async () => {
    if (!selectedMessage) return;
    const message = selectedMessage;
    const requestId = ++composeRequestIdRef.current;
    const { attachments, failedCount } = await loadInlineAttachments(message);
    if (requestId !== composeRequestIdRef.current) return;
    if (failedCount > 0) toast.warning(t('inlineAttachmentsLoadError'));
    const ownEmail = account?.email?.toLowerCase();
    const replyRecipients = message.replyTo?.length
      ? message.replyTo
      : [message.from];
    const recipients = [...replyRecipients, ...message.to, ...(message.cc || [])]
      .filter((recipient) => recipient.email.toLowerCase() !== ownEmail)
      .filter(
        (recipient, index, values) =>
          values.findIndex((item) => item.email.toLowerCase() === recipient.email.toLowerCase()) ===
          index
      )
      .map((recipient) =>
        recipient.name ? `${recipient.name} <${recipient.email}>` : recipient.email
      );
    setReplyTo({
      subject: message.subject,
      from: replyRecipients[0] || message.from,
      body: message.body.html || message.body.text || '',
      recipients,
      attachments,
      ...replyThreading(message),
    });
    setForwardFrom(null);
    setLoadedDraft(null);
    setActiveDraftTabId(null);
    setComposerMode('inline');
    setComposeOpen(true);
  };

  const handleForward = async () => {
    if (!selectedMessage) return;
    const message = selectedMessage;
    const requestId = ++composeRequestIdRef.current;
    const { attachments, failedCount } = await loadInlineAttachments(message);
    if (requestId !== composeRequestIdRef.current) return;
    if (failedCount > 0) toast.warning(t('inlineAttachmentsLoadError'));
    setForwardFrom({
      subject: message.subject,
      body: message.body.html || message.body.text || '',
      attachments,
    });
    setReplyTo(null);
    setLoadedDraft(null);
    setActiveDraftTabId(null);
    setComposerMode('inline');
    setComposeOpen(true);
  };

  const handleArchive = async () => {
    if (!selectedMessage) return;
    const succeeded = await handleBulkAction('archive', undefined, new Set([selectedMessage.id]));
    if (succeeded) navigateToList();
  };

  const handleDelete = async () => {
    if (selectedMessage) {
      const succeeded = await handleBulkAction('delete', undefined, new Set([selectedMessage.id]));
      if (succeeded) navigateToList();
    }
  };

  const spamFolder = folders.find((folder) => folder.role === 'spam');
  const isSelectedMessageSpam = Boolean(
    spamFolder?.id && selectedMessage?.folderIds?.includes(spamFolder.id),
  );
  const handleSelectedMessageSpamChange = async (toSpam: boolean) => {
    if (!selectedMessage) return;
    const folderIds = selectedMessage.folderIds;
    const sourceFolderId = toSpam
      ? folderIds?.find((id) => id === messagesFolderId) ?? folderIds?.[0]
      : spamFolder?.id;
    const succeeded = await handleBulkAction(
      toSpam ? 'spam' : 'notSpam',
      sourceFolderId ? { sourceFolderId } : undefined,
      new Set([selectedMessage.id]),
    );
    if (succeeded) navigateToList();
  };

  const handleMinimizeDraft = useCallback((draft: MinimizedDraft) => {
    setMinimizedDrafts((prev) => {
      // Matched by tab, not by draft id: the saved draft got a new id.
      const existing = prev.find((d) => d.tabId === draft.tabId);
      if (existing) return prev.map((d) => (d.tabId === draft.tabId ? draft : d));
      return [...prev, draft];
    });
    setComposeOpen(false);
    setActiveDraftTabId(null);
  }, []);

  const handleRestoreDraft = useCallback(
    (tabId: string) => {
      const draft = minimizedDrafts.find((d) => d.tabId === tabId);
      if (draft) {
        composeRequestIdRef.current += 1;
        setLoadedDraft(null);
        setActiveDraftTabId(tabId);
        setReplyTo(null);
        setForwardFrom(null);
        setComposerMode('floating');
        setComposeOpen(true);
      }
    },
    [minimizedDrafts]
  );

  const handleCloseDraft = useCallback((tabId: string) => {
    setMinimizedDrafts((prev) => prev.filter((d) => d.tabId !== tabId));
  }, []);

  const handleDraftSent = useCallback((tabId: string) => {
    setMinimizedDrafts((prev) => prev.filter((d) => d.tabId !== tabId));
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: ['messages'] }),
      queryClient.invalidateQueries({ queryKey: ['folders'] }),
      queryClient.invalidateQueries({ queryKey: ['mail-thread'] }),
      queryClient.invalidateQueries({ queryKey: ['message'] }),
    ]);
    refetchFolders();
  }, [queryClient, refetchFolders]);

  const handleDraftSaved = useCallback((saved: SavedDraftTab) => {
    setMinimizedDrafts((prev) =>
      prev.map((draft) => (draft.tabId === saved.tabId ? { ...draft, ...saved } : draft))
    );
  }, []);

  const handleComposeClose = useCallback(() => {
    composeRequestIdRef.current += 1;
    setComposeOpen(false);
    setReplyTo(null);
    setForwardFrom(null);
    setActiveDraftTabId(null);
    setLoadedDraft(null);
  }, []);

  const openDraftForEditing = useCallback(
    async (messageId: string) => {
      if (openingDraftIdRef.current === messageId) return;
      composeRequestIdRef.current += 1;
      openingDraftIdRef.current = messageId;
      try {
        const res = await fetch(`/api/mail/messages/${messageId}`);
        if (!res.ok) {
          toast.error(t('draftLoadError'));
          return;
        }
        const messageDetail: MessageDetail = await res.json();
        if (!isDraftMessage(messageDetail)) {
          navigateToMessage(messageId);
          return;
        }
        const draft: Draft = draftFromMessageDetail(messageDetail);
        setLoadedDraft(draft);
        setActiveDraftTabId(null);
        setReplyTo(null);
        setForwardFrom(null);
        setComposerMode('floating');
        setComposeOpen(true);
        navigateToList();
      } catch {
        toast.error(t('draftLoadErrorTitle'));
      } finally {
        openingDraftIdRef.current = null;
      }
    },
    [navigateToList, navigateToMessage, t]
  );

  const handleMessageDoubleClick = useCallback(
    (message: MessageListItem) => {
      const selectedFolder = folders.find((f) => f.id === selectedFolderId);
      if (selectedFolder?.role === 'drafts' && isDraftMessage(message)) {
        void openDraftForEditing(message.id);
      } else {
        navigateToMessage(message.id);
      }
    },
    [selectedFolderId, folders, navigateToMessage, openDraftForEditing]
  );

  const activeDraft = activeDraftTabId
    ? minimizedDrafts.find((d) => d.tabId === activeDraftTabId)
    : null;
  const composeDraft =
    loadedDraft ||
    (activeDraft
      ? {
          id: activeDraft.id,
          to: parseEmailList(activeDraft.to),
          cc: activeDraft.showCc ? parseEmailList(activeDraft.cc) : [],
          bcc: activeDraft.showBcc ? parseEmailList(activeDraft.bcc) : [],
          subject: activeDraft.subject,
          html: activeDraft.html,
          identityId: activeDraft.identityId,
          attachments: activeDraft.attachments,
          ...(activeDraft.inReplyTo ? { inReplyTo: activeDraft.inReplyTo } : {}),
          ...(activeDraft.references?.length ? { references: activeDraft.references } : {}),
        }
      : undefined);

  const handleFolderSelect = (id: string) => {
    setSelectedFolderId(id);
    setSelectedIds(new Set());
    navigateToList({ ...currentMailUrlState, folderId: id });
    if (isMobile || isTablet) setSidebarOpen(false);
  };

  const handleQuickFilterChange = (filter?: QuickFilterType) => {
    setQuickFilter(filter);
    setFilterGroup(undefined);
    navigateToList({
      ...currentMailUrlState,
      folderId: selectedFolderId || undefined,
      quickFilter: filter,
    });
    if (isMobile || isTablet) setSidebarOpen(false);
  };

  const handleSearchChange = useCallback((query: string) => {
    setSearchQuery(query);
    if (FilterQueryParser.isStructured(query)) {
      setFilterGroup(FilterQueryParser.parse(query).filterGroup);
    } else {
      setFilterGroup(undefined);
    }
  }, [setSearchQuery]);

  const handlePresentationChange = () => {
    const nextConversationView = !conversationView;
    setConversationView(nextConversationView);
    const nextState: MailListUrlState = {
      ...currentMailUrlState,
      presentation: nextConversationView ? 'conversation' : 'flat',
    };
    const href = selectedMessageId
      ? buildMailMessageHref(locale, selectedMessageId, nextState)
      : buildMailListHref(locale, nextState);
    router.replace(href, { scroll: false });
  };

  const selectedFolder = useMemo(
    () => folders.find((folder) => folder.id === selectedFolderId),
    [folders, selectedFolderId]
  );

  const handleMessageClick = (message: MessageListItem) => {
    if (selectedFolder?.role === 'drafts' && isDraftMessage(message)) {
      void openDraftForEditing(message.id);
      if (isMobile) setSidebarOpen(false);
      return;
    }
    navigateToMessage(message.id);
    if (isMobile) setSidebarOpen(false);
  };

  useEffect(() => {
    if (selectedFolder?.role !== 'drafts' || !routeMessageId || composeOpen) return;
    const routeMessage = messages.find((message) => message.id === routeMessageId);
    if (routeMessage && !isDraftMessage(routeMessage)) return;
    void openDraftForEditing(routeMessageId);
  }, [composeOpen, messages, openDraftForEditing, routeMessageId, selectedFolder?.role]);

  const folderIcons: Record<string, React.ReactNode> = {
    inbox: <Inbox className="h-4 w-4" />,
    sent: <Send className="h-4 w-4" />,
    drafts: <FileText className="h-4 w-4" />,
    trash: <Trash2 className="h-4 w-4" />,
    spam: <AlertTriangle className="h-4 w-4" />,
    archive: <Archive className="h-4 w-4" />,
    custom: <FileText className="h-4 w-4" />,
  };

  const activeHotkeys = hotkeys ?? [];
  const composeKeys = activeHotkeyKeys(activeHotkeys, 'compose');
  const deleteKeys = activeHotkeyKeys(activeHotkeys, 'delete');
  const replyKeys = activeHotkeyKeys(activeHotkeys, 'reply');
  const forwardKeys = activeHotkeyKeys(activeHotkeys, 'forward');

  useHotkeys(
    composeKeys ?? DEFAULT_HOTKEYS[0]!.keys,
    (e) => {
      e.preventDefault();
      if (!composeOpen) {
        composeRequestIdRef.current += 1;
        setReplyTo(null);
        setForwardFrom(null);
        setLoadedDraft(null);
        setActiveDraftTabId(null);
        setComposerMode('floating');
        setComposeOpen(true);
      }
    },
    { enabled: !!composeKeys && !isMobile }
  );

  useHotkeys(
    '/',
    (e) => {
      if (composeOpen) return;
      e.preventDefault();
      document.querySelector<HTMLInputElement>('[data-mail-search]')?.focus();
    },
    { enabled: !composeOpen }
  );

  useHotkeys(
    'ctrl+/',
    (e) => {
      e.preventDefault();
      toast.info(t('hotkeysHint'));
    },
    { enabled: !isMobile }
  );

  useHotkeys(
    deleteKeys ?? DEFAULT_HOTKEYS[3]!.keys,
    (e) => {
      if (selectedIds.size > 0 && !composeOpen) {
        e.preventDefault();
        handleBulkAction('delete');
      }
    },
    { enabled: !!deleteKeys && !isMobile && selectedIds.size > 0 }
  );

  useHotkeys(
    replyKeys ?? DEFAULT_HOTKEYS[1]!.keys,
    (e) => {
      if (selectedMessage && !composeOpen) {
        e.preventDefault();
        handleReply();
      }
    },
    { enabled: !!replyKeys && !isMobile && !!selectedMessage }
  );

  useHotkeys(
    forwardKeys ?? DEFAULT_HOTKEYS[2]!.keys,
    (e) => {
      if (selectedMessage && !composeOpen) {
        e.preventDefault();
        handleForward();
      }
    },
    { enabled: !!forwardKeys && !isMobile && !!selectedMessage }
  );

  const swipeHandlers = useSwipeable({
    onSwipedRight: () => {
      if (isMobile && selectedMessageId) {
        navigateToList();
      }
    },
    trackMouse: false,
    trackTouch: true,
    preventScrollOnSwipe: true,
    delta: 50,
  });

  const selectedMessages = messages.filter((message) => selectedIds.has(message.id));
  const shouldMarkRead = selectedMessages.some((message) => message.flags.unread);
  const allSelectedImportant =
    selectedMessages.length > 0 && selectedMessages.every((message) => message.flags.important);
  const currentFolder = folders.find((folder) => folder.id === selectedFolderId);
  const isInboxFolder = currentFolder?.role === 'inbox';
  const isSpamFolder = currentFolder?.role === 'spam';
  const inboxFolder = folders.find((folder) => folder.role === 'inbox');
  const isNavigationOverlay = isMobile || isTablet;
  const handleReaderStar = (starred: boolean) => {
    if (!selectedMessageId) return;
    updateMessageInList(selectedMessageId, (message) => ({
      ...message,
      flags: { ...message.flags, starred },
    }));
    updateMessageDetail(selectedMessageId, (message) => ({
      ...message,
      flags: { ...message.flags, starred },
    }));
  };
  const handleToggleStar = async (messageId: string, starred: boolean) => {
    updateMessageInList(messageId, (message) => ({
      ...message,
      flags: { ...message.flags, starred },
    }));
    updateMessageDetail(messageId, (message) => ({
      ...message,
      flags: { ...message.flags, starred },
    }));
    try {
      const res = await fetch(`/api/mail/messages/${messageId}/flags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ starred }),
      });
      if (!res.ok) throw new Error('Failed to update star');
    } catch (error) {
      updateMessageInList(messageId, (message) => ({
        ...message,
        flags: { ...message.flags, starred: !starred },
      }));
      updateMessageDetail(messageId, (message) => ({
        ...message,
        flags: { ...message.flags, starred: !starred },
      }));
      toast.error(t('starError'));
    }
  };
  const handleReaderRead = (read: boolean) => {
    if (!selectedMessageId) return;
    const message = messages.find((candidate) => candidate.id === selectedMessageId);
    const wasUnread = message?.flags.unread;
    updateMessageInList(selectedMessageId, (current) => ({
      ...current,
      flags: { ...current.flags, unread: !read },
    }));
    updateMessageDetail(selectedMessageId, (current) => ({
      ...current,
      flags: { ...current.flags, unread: !read },
    }));
    if (selectedFolderId && wasUnread !== undefined) {
      const delta = read && wasUnread ? -1 : !read && !wasUnread ? 1 : 0;
      if (delta !== 0) updateFolderCount(selectedFolderId, delta);
    }
    queryClient.invalidateQueries({ queryKey: ['folders'] });
    refetchFolders();
  };
  const handleReaderImportant = (important: boolean) => {
    if (!selectedMessageId) return;
    updateMessageInList(selectedMessageId, (message) => ({
      ...message,
      flags: { ...message.flags, important },
    }));
    updateMessageDetail(selectedMessageId, (message) => ({
      ...message,
      flags: { ...message.flags, important },
    }));
  };
  const inlineReplyComposer = composeOpen && composerMode === 'inline' ? (
    <Compose
      open
      mode="inline"
      onClose={handleComposeClose}
      onDraftSent={handleDraftSent}
      onDraftDeleted={handleDraftSent}
      identities={settings?.aliases}
      undoSendSeconds={settings?.undoSendSeconds ?? 5}
      replyTo={replyTo || undefined}
      forwardFrom={forwardFrom || undefined}
      signatures={settings?.signatures || []}
    />
  ) : null;

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['folders'] }),
        refetchFolders(),
        queryClient.invalidateQueries({ queryKey: ['messages'] }),
        refetchMessages(),
      ]);
      toast.success(t('refreshed'));
    } catch (error) {
      toast.error(t('refreshError'));
    } finally {
      setTimeout(() => setIsRefreshing(false), 500);
    }
  };

  const bulkActionsToolbar = selectedIds.size > 0 ? (
    <div
      className="flex min-w-0 items-center gap-1"
      role="toolbar"
      aria-label={t('selectionActions')}
    >
      <Button
        variant="ghost"
        size="icon"
        onClick={() => {
          setSelectedIds(new Set());
          setAllMessagesSelected(false);
        }}
        className="h-8 w-8 flex-shrink-0 max-md:h-11 max-md:w-11"
        aria-label={t('clearSelection')}
        title={t('clearSelection')}
      >
        <X className="h-4 w-4" strokeWidth={1.8} />
      </Button>
      {isInboxFolder && (
        <Button
          variant="ghost"
          size="icon"
          onClick={() => handleBulkAction('archive')}
          className="h-8 w-8 max-md:h-11 max-md:w-11"
          aria-label={t('archiveAria')}
          title={t('archive')}
        >
          <Archive className="h-4 w-4" strokeWidth={1.8} />
        </Button>
      )}
      <Button
        variant="ghost"
        size="icon"
        onClick={() => handleBulkAction(shouldMarkRead ? 'markRead' : 'markUnread')}
        className="h-8 w-8 max-md:h-11 max-md:w-11"
        aria-label={shouldMarkRead ? t('markReadAria') : t('markUnreadAria')}
        title={shouldMarkRead ? t('markRead') : t('markUnread')}
      >
        {shouldMarkRead ? (
          <MailOpen className="h-4 w-4" strokeWidth={1.8} />
        ) : (
          <Mail className="h-4 w-4" strokeWidth={1.8} />
        )}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8 max-md:h-11 max-md:w-11"
            aria-label={t('moveAria')}
            title={t('move')}
          >
            <FolderIcon className="h-4 w-4" strokeWidth={1.8} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-h-[300px] overflow-y-auto">
          {folders
            .filter((folder) => folder.id !== selectedFolderId)
            .map((folder) => (
              <DropdownMenuItem
                key={folder.id}
                onClick={() => handleBulkAction('move', { folderId: folder.id })}
                className="min-h-10"
              >
                {folderIcons[folder.role] || folderIcons.custom}
                <span className="ml-2">{getLocalizedFolderName(folder, tFolderRoles)}</span>
              </DropdownMenuItem>
            ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        variant="ghost"
        size="icon"
        onClick={() => handleBulkAction('delete')}
        className="h-8 w-8 text-destructive hover:bg-destructive/10 hover:text-destructive max-md:h-11 max-md:w-11"
        aria-label={t('deleteAria')}
        title={t('delete')}
      >
        <Trash2 className="h-4 w-4" strokeWidth={1.8} />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8 max-md:h-11 max-md:w-11"
            aria-label={t('moreActions')}
            title={t('moreActions')}
          >
            <MoreHorizontal className="h-4 w-4" strokeWidth={1.8} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {isSpamFolder && inboxFolder && (
            <DropdownMenuItem onClick={() => handleBulkAction('notSpam')}>
              <Inbox className="mr-2 h-4 w-4" strokeWidth={1.8} />
              {t('notSpam')}
            </DropdownMenuItem>
          )}
          {!isSpamFolder && (
            <DropdownMenuItem onClick={() => handleBulkAction('spam')}>
              <AlertTriangle className="mr-2 h-4 w-4" strokeWidth={1.8} />
              {t('toSpam')}
            </DropdownMenuItem>
          )}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={allMessagesSelected}>
              <Tag className="mr-2 h-4 w-4" strokeWidth={1.8} />
              {t('labels')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-[280px] overflow-y-auto">
              {labels.length > 0 ? (
                labels.map((label) => (
                  <DropdownMenuCheckboxItem
                    key={label.id}
                    checked={
                      selectedMessages.length > 0 &&
                      selectedMessages.every((message) =>
                        message.labels?.includes(label.id)
                      )
                    }
                    onCheckedChange={() => handleBulkLabel(label.id)}
                  >
                    <span
                      className="mr-2 h-2 w-2 rounded-full border border-border"
                      style={{
                        backgroundColor: label.color || 'hsl(var(--primary))',
                      }}
                    />
                    {label.name}
                  </DropdownMenuCheckboxItem>
                ))
              ) : (
                <DropdownMenuItem disabled>{t('noLabels')}</DropdownMenuItem>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem onClick={() => handleBulkAction('star')}>
            <Star className="mr-2 h-4 w-4" strokeWidth={1.8} />
            {t('star')}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() =>
              handleBulkAction(
                allSelectedImportant ? 'unmarkImportant' : 'markImportant'
              )
            }
          >
            <AlertCircle className="mr-2 h-4 w-4" strokeWidth={1.8} />
            {t('important')}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={handleBulkExport}>
            <FileDown className="mr-2 h-4 w-4" strokeWidth={1.8} />
            {t('export')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  ) : null;

  return (
    <div
      id="main-content"
      className="mail-app-shell flex h-dvh flex-col overflow-hidden"
      role="main"
      aria-label={t('appLabel')}
    >
      {isMobile && (
        <div className="mail-panel-muted flex items-center gap-2 border-b border-border p-3 md:hidden">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setSidebarOpen(!sidebarOpen)}
            className="min-h-[44px] min-w-[44px] rounded-2xl bg-background/70 text-foreground shadow-sm touch-manipulation hover:mail-hover-surface"
            aria-label={t('openMenu')}
          >
            <Menu className="h-6 w-6" />
          </Button>
          <div className="flex-1 text-foreground">
            <img src="/icons/mail-icon.png" alt={t('appName')} className="h-5 w-5 inline mr-2" />
            <span className="text-lg font-bold">{t('appName')}</span>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => {
              composeRequestIdRef.current += 1;
              setReplyTo(null);
              setForwardFrom(null);
              setLoadedDraft(null);
              setActiveDraftTabId(null);
              setComposerMode('floating');
              setComposeOpen(true);
            }}
            className="min-h-[44px] min-w-[44px] rounded-2xl bg-background/70 text-foreground shadow-sm touch-manipulation hover:mail-hover-surface"
            aria-label={t('composeMail')}
          >
            <FileText className="h-6 w-6" />
          </Button>
        </div>
      )}
      <div className="relative flex flex-1 overflow-hidden">
        {(!isNavigationOverlay || sidebarOpen) && (
          <>
            {isNavigationOverlay && sidebarOpen && (
              <div
                className="fixed inset-0 z-40 bg-black/50"
                onClick={() => setSidebarOpen(false)}
              />
            )}
            <div
              className={`
              ${isNavigationOverlay ? 'fixed inset-y-0 left-0 z-50 w-60 bg-background shadow-lg' : 'relative overflow-hidden'}
              ${isNavigationOverlay && !sidebarOpen ? 'hidden' : ''}
            `}
            >
              <Sidebar
                folders={folders}
                selectedFolderId={selectedFolderId}
                quota={mailboxQuota}
                onFolderSelect={handleFolderSelect}
                onCompose={() => {
                  composeRequestIdRef.current += 1;
                  setReplyTo(null);
                  setForwardFrom(null);
                  setLoadedDraft(null);
                  setActiveDraftTabId(null);
                  setComposerMode('floating');
                  setComposeOpen(true);
                  if (isNavigationOverlay) setSidebarOpen(false);
                }}
                isMobile={isNavigationOverlay}
                onClose={() => setSidebarOpen(false)}
                onDropMessage={handleMoveMessage}
                onOpenScheduled={() => {
                  setScheduledOpen(true);
                  if (isNavigationOverlay) setSidebarOpen(false);
                }}
              />
            </div>
          </>
        )}
        <section className="flex min-w-0 flex-1 flex-col" aria-label={t('workspaceLabel')}>
          {(!isMobile || !selectedMessageId) && (
            <header className="mail-panel-surface flex min-h-16 flex-shrink-0 items-center gap-4 border-b border-border px-4 py-2 max-md:min-h-14 max-md:px-3">
              {isTablet && (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setSidebarOpen(true)}
                  className="min-h-11 min-w-11 flex-shrink-0 rounded-lg"
                  aria-label={t('openMenu')}
                >
                  <Menu className="h-5 w-5" />
                </Button>
              )}
              {selectedMessageId && !isMobile && (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => navigateToList()}
                  className="h-10 w-10 flex-shrink-0 rounded-control"
                  aria-label={t('backToList')}
                  title={t('backToList')}
                >
                  <ArrowLeft className="h-5 w-5" strokeWidth={1.8} />
                </Button>
              )}
              <div className="min-w-0 flex-shrink-0 max-md:hidden">
                <p className="truncate text-sm font-semibold text-foreground">
                  {selectedFolder ? getLocalizedFolderName(selectedFolder, tFolderRoles) : t('allMail')}
                </p>
              </div>
              <SearchBar
                value={searchQuery}
                onChange={handleSearchChange}
                onFilterChange={(_nextQuickFilter, nextFilterGroup) => {
                  setFilterGroup(nextFilterGroup);
                }}
                placeholder={t('searchPlaceholder')}
                className="mx-auto w-full max-w-2xl"
              />
              {!selectedMessageId && (
                <div className="flex flex-shrink-0 items-center gap-2 max-md:hidden">
                  <QuickFilters
                    activeFilter={quickFilter}
                    onFilterChange={handleQuickFilterChange}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 rounded-lg shadow-none"
                    onClick={handleRefresh}
                    disabled={isRefreshing}
                    title={t('refresh')}
                    aria-label={t('refresh')}
                  >
                    <RefreshCw className={cn('h-4 w-4', isRefreshing && 'animate-spin')} strokeWidth={1.8} />
                  </Button>
                  <Button
                    variant={conversationView ? 'secondary' : 'ghost'}
                    size="sm"
                    onClick={handlePresentationChange}
                    className="h-8 rounded-lg px-2 shadow-none"
                    title={conversationView ? t('switchToNormal') : t('switchToThread')}
                    aria-label={conversationView ? t('switchToNormal') : t('switchToThread')}
                  >
                    <MessageSquare className="mr-1 h-4 w-4" strokeWidth={1.8} />
                    <span>{t('threads')}</span>
                  </Button>
                </div>
              )}
              {!selectedMessageId && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="hidden h-9 w-9 flex-shrink-0 rounded-lg shadow-none max-md:flex"
                      title={t('listOptions')}
                      aria-label={t('listOptions')}
                    >
                      <SlidersHorizontal className="h-4 w-4" strokeWidth={1.8} />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-64 p-2">
                    <QuickFilters
                      activeFilter={quickFilter}
                      onFilterChange={handleQuickFilterChange}
                      asSubmenu
                    />
                    <DropdownMenuItem
                      onClick={handleRefresh}
                      disabled={isRefreshing}
                      className="mt-1"
                    >
                      <RefreshCw className={cn('mr-2 h-4 w-4', isRefreshing && 'animate-spin')} strokeWidth={1.8} />
                      {t('refresh')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={handlePresentationChange}>
                      <MessageSquare className="mr-2 h-4 w-4" strokeWidth={1.8} />
                      {conversationView ? t('switchToNormal') : t('switchToThread')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              <AccountMenu account={account || null} />
            </header>
          )}
          {!isOnline && (
            <div
              className="flex flex-shrink-0 items-center gap-3 border-b border-border bg-muted/70 px-4 py-2 text-sm"
              role="status"
              aria-live="polite"
            >
              <WifiOff className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
              <span>{t('offline')}</span>
            </div>
          )}
          {isOnline && hasConnectionProblem && (
            <div
              className="flex flex-shrink-0 items-center gap-3 border-b border-[hsl(var(--status-warning)/0.35)] bg-[hsl(var(--status-warning)/0.1)] px-4 py-2 text-sm"
              role="alert"
            >
              <AlertTriangle className="h-4 w-4 flex-shrink-0 text-[hsl(var(--status-warning))]" />
              <span className="flex-1">{t('connectionWarning')}</span>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 rounded-lg px-2 font-medium"
                onClick={() => router.push(`/${locale}/settings/stalwart`)}
              >
                {t('openSystemSettings')}
              </Button>
            </div>
          )}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {!selectedMessageId && (
              <div
                className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
                suppressHydrationWarning
                {...(isMobile ? swipeHandlers : {})}
              >
                <div className="flex-1 min-h-0">
                  <MessageList
                    key={listScopeKey}
                    messages={messages}
                    activeMessageId={selectedMessageId}
                    selectedIds={selectedIds}
                    conversationView={conversationView}
                    density={settings?.ui?.density || 'comfortable'}
                    groupBy={settings?.ui?.groupBy || 'none'}
                    folderId={selectedFolderId ?? undefined}
                    toolbarActions={bulkActionsToolbar}
                    onToggleStar={handleToggleStar}
                    onClearSelection={() => {
                      setSelectedIds(new Set());
                      setAllMessagesSelected(false);
                    }}
                    onSelect={(id, multi) => {
                      if (multi) {
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(id)) next.delete(id);
                          else next.add(id);
                          return next;
                        });
                        setAllMessagesSelected(false);
                      } else {
                        setSelectedIds(new Set([id]));
                        setAllMessagesSelected(false);
                      }
                    }}
                    onSelectAll={() => {
                      if (selectedIds.size === messages.length && messages.length > 0) {
                        setSelectedIds(new Set());
                        setAllMessagesSelected(false);
                      } else {
                        setSelectedIds(new Set(messages.map((m) => m.id)));
                        setAllMessagesSelected(false);
                      }
                    }}
                    onSelectAllInFolder={handleSelectAllInFolder}
                    isSelectingAllInFolder={isSelectingAllInFolder}
                    allMessagesSelected={allMessagesSelected}
                    onMessageClick={handleMessageClick}
                    getMessageHref={selectedFolder?.role !== 'drafts'
                      ? (message) => buildMailMessageHref(locale, message.id, currentMailUrlState)
                      : undefined}
                    onMessageDoubleClick={handleMessageDoubleClick}
                    onLoadMore={() => {
                      if (hasNextPage && !isFetchingNextPage) fetchNextPage();
                    }}
                    hasMore={hasNextPage}
                    isLoading={isMessagesLoading}
                    isFetchingMore={isFetchingNextPage}
                    isSearching={debouncedSearch.length > 0}
                    error={isMessagesError ? (messagesError as Error) : null}
                    onRetry={() => void refetchMessages()}
                    initialTopMostItemIndex={
                      listScrollPositionsRef.current.get(listScopeKey)
                      ?? (typeof window !== 'undefined'
                        ? readMailScrollPosition(listScopeKey, window.sessionStorage)
                        : 0)
                    }
                    onTopMostItemChange={(index) => {
                      listScrollPositionsRef.current.set(listScopeKey, index);
                      if (typeof window !== 'undefined') {
                        writeMailScrollPosition(listScopeKey, index, window.sessionStorage);
                      }
                    }}
                    initialScrollOffset={
                      typeof window !== 'undefined'
                        ? readMailScrollOffset(listScopeKey, window.sessionStorage)
                        : 0
                    }
                    onScrollOffsetChange={(offset) => {
                      if (typeof window !== 'undefined') {
                        writeMailScrollOffset(listScopeKey, offset, window.sessionStorage);
                      }
                    }}
                    onDragStart={() => {}}
                  />
                </div>
              </div>
            )}
            {!!selectedMessageId && (
              <div
                className={`
              flex-1 min-w-0
              ${isMobile ? 'fixed inset-0 z-40 bg-background' : 'overflow-hidden'}
              ${isMobile && !selectedMessageId ? 'hidden' : ''}
            `}
                {...(isMobile && selectedMessageId ? swipeHandlers : {})}
              >
                {isMobile && (
                  <div className="mail-panel-muted flex items-center gap-2 border-b border-border p-3 flex-shrink-0">
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        navigateToList();
                      }}
                      className="min-h-[44px] min-w-[44px] rounded-2xl bg-background/70 text-foreground shadow-sm touch-manipulation hover:mail-hover-surface"
                      aria-label={t('backToList')}
                    >
                      <ArrowLeft className="h-6 w-6" />
                    </Button>
                    <span className="text-sm font-medium truncate flex-1">
                      {selectedMessage?.subject || ''}
                    </span>
                  </div>
                )}
                {conversationView && selectedMessage && selectedThread ? (
                  <ConversationReader
                    thread={selectedThread}
                    activeMessage={selectedMessage}
                    onActivateMessage={navigateToMessage}
                    getMessageHref={(messageId) =>
                      buildMailMessageHref(locale, messageId, currentMailUrlState)
                    }
                    onReply={handleReply}
                    onReplyAll={handleReplyAll}
                    onForward={handleForward}
                    onArchive={handleArchive}
                    onDelete={handleDelete}
                    onSpam={() => void handleSelectedMessageSpamChange(true)}
                    onNotSpam={() => void handleSelectedMessageSpamChange(false)}
                    isSpam={isSelectedMessageSpam}
                    onStar={handleReaderStar}
                    onMarkRead={handleReaderRead}
                    onToggleImportant={handleReaderImportant}
                    inlineComposer={inlineReplyComposer}
                  />
                ) : (
                <MessageViewer
                  key={selectedMessageId || 'empty-viewer'}
                  message={selectedMessage || null}
                  onReply={handleReply}
                  onReplyAll={handleReplyAll}
                  onForward={handleForward}
                  onArchive={handleArchive}
                  onDelete={handleDelete}
                  onSpam={() => void handleSelectedMessageSpamChange(true)}
                  onNotSpam={() => void handleSelectedMessageSpamChange(false)}
                  isSpam={isSelectedMessageSpam}
                  onStar={handleReaderStar}
                  onMarkRead={handleReaderRead}
                  onToggleImportant={handleReaderImportant}
                  isLoading={isMessageLoading}
                  hasSelection={!!selectedMessageId}
                  error={messageError}
                  isMobile={isMobile}
                  onBack={navigateToList}
                  inlineComposer={inlineReplyComposer}
                />
                )}
              </div>
            )}
          </div>
        </section>
      </div>
      <Compose
        open={composeOpen && composerMode === 'floating'}
        mode="floating"
        onClose={handleComposeClose}
        onMinimize={handleMinimizeDraft}
        onDraftSaved={handleDraftSaved}
        onDraftSent={handleDraftSent}
        onDraftDeleted={handleDraftSent}
        replyTo={replyTo || undefined}
        forwardFrom={forwardFrom || undefined}
        initialDraft={composeDraft}
        tabId={activeDraftTabId ?? undefined}
        identities={settings?.aliases}
        undoSendSeconds={settings?.undoSendSeconds ?? 5}
        signatures={settings?.signatures || []}
      />
      {scheduledOpen && (
        <ScheduledSendPanel open onClose={() => setScheduledOpen(false)} />
      )}
      {minimizedDrafts.length > 0 && (
        <div className="fixed bottom-0 right-4 flex gap-2 z-50 max-md:right-2 max-md:bottom-16">
          {minimizedDrafts.map((draft) => (
            <div
              key={draft.tabId}
              className="flex cursor-pointer items-center gap-2 rounded-t-2xl border border-border bg-background/95 px-3 py-2 shadow-lg transition-colors hover:mail-hover-surface"
              onClick={() => handleRestoreDraft(draft.tabId)}
            >
              <FileText className="h-4 w-4 text-muted-foreground" />
              <span className="text-sm max-w-[150px] truncate">
                {draft.subject || draft.to || ''}
              </span>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  handleCloseDraft(draft.tabId);
                }}
                className="p-1 hover:bg-destructive/20 rounded"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}
      {children}
    </div>
  );
}
