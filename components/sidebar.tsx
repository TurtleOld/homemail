'use client';

import { useState, useMemo, useCallback } from 'react';
import type { Folder, MailboxQuota } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { MailboxQuota as MailboxQuotaIndicator } from '@/components/mailbox-quota';
import {
  Inbox,
  Send,
  FileText,
  Trash2,
  AlertTriangle,
  Clock,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useTranslations } from 'next-intl';
import { getLocalizedFolderName } from '@/lib/folder-name';
import { buildFolderTree, type FolderNode } from '@/lib/folder-tree';

interface SidebarProps {
  folders: Folder[];
  selectedFolderId: string | null;
  onFolderSelect: (folderId: string) => void;
  onCompose: () => void;
  isMobile?: boolean;
  onClose?: () => void;
  onDropMessage?: (messageId: string, folderId: string) => void;
  quota?: MailboxQuota | null;
  onOpenScheduled?: () => void;
}

const folderIcons: Record<string, React.ReactNode> = {
  inbox: <Inbox className="h-4 w-4" />,
  sent: <Send className="h-4 w-4" />,
  drafts: <FileText className="h-4 w-4" />,
  trash: <Trash2 className="h-4 w-4" />,
  spam: <AlertTriangle className="h-4 w-4" />,
  custom: <FileText className="h-4 w-4" />,
};

export function Sidebar({
  folders,
  selectedFolderId,
  onFolderSelect,
  onCompose,
  isMobile = false,
  onClose,
  onDropMessage,
  quota,
  onOpenScheduled,
}: SidebarProps) {
  const t = useTranslations('sidebar');
  const tFolderRoles = useTranslations('folderRoles');
  const getFolderName = useCallback(
    (folder: Folder) => getLocalizedFolderName(folder, tFolderRoles),
    [tFolderRoles]
  );
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [draggedOverFolderId, setDraggedOverFolderId] = useState<string | null>(null);
  const [showCustomFolders, setShowCustomFolders] = useState(false);
  const [collapsedFolderIds, setCollapsedFolderIds] = useState<Set<string>>(new Set());

  const organizedFolders = useMemo(() => buildFolderTree(folders), [folders]);

  const toggleFolderCollapsed = useCallback((folderId: string) => {
    setCollapsedFolderIds((current) => {
      const next = new Set(current);
      if (next.has(folderId)) {
        next.delete(folderId);
      } else {
        next.add(folderId);
      }
      return next;
    });
  }, []);

  const systemFolders = useMemo(
    () => organizedFolders.filter((folder) => folder.role !== 'custom'),
    [organizedFolders]
  );
  const customFolders = useMemo(
    () => organizedFolders.filter((folder) => folder.role === 'custom'),
    [organizedFolders]
  );

  const renderFolderItem = (folder: FolderNode, level = 0): React.ReactNode => {
    const hasChildren = folder.children.length > 0;
    const isFolderCollapsed = collapsedFolderIds.has(folder.id);
    const folderName = getFolderName(folder);

    return (
      <div key={folder.id}>
        <div className="flex items-center">
          {hasChildren && (
            <button
              type="button"
              onClick={() => toggleFolderCollapsed(folder.id)}
              aria-expanded={!isFolderCollapsed}
              aria-label={
                isFolderCollapsed
                  ? t('expandFolder', { name: folderName })
                  : t('collapseFolder', { name: folderName })
              }
              className="flex h-8 w-6 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
            >
              {isFolderCollapsed ? (
                <ChevronRight className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          )}
          <button
            onClick={() => {
              if (folder.role !== 'custom') {
                setShowCustomFolders(false);
              }
              onFolderSelect(folder.id);
            }}
            onDragOver={(e) => {
              if (onDropMessage) {
                e.preventDefault();
                e.stopPropagation();
                setDraggedOverFolderId(folder.id);
              }
            }}
            onDragLeave={() => {
              if (onDropMessage) {
                setDraggedOverFolderId(null);
              }
            }}
            onDrop={(e) => {
              if (onDropMessage) {
                e.preventDefault();
                e.stopPropagation();
                setDraggedOverFolderId(null);
                try {
                  const data = e.dataTransfer.getData('application/json');
                  if (data) {
                    const parsed = JSON.parse(data);
                    if (parsed.type === 'message' && parsed.id) {
                      onDropMessage(parsed.id, folder.id);
                    }
                  } else {
                    const messageId = e.dataTransfer.getData('text/plain');
                    if (messageId) {
                      onDropMessage(messageId, folder.id);
                    }
                  }
                } catch (error) {
                  console.error('Error handling drop:', error);
                }
              }
            }}
            className={cn(
              'group flex w-full items-center gap-3 rounded-control px-3 py-2.5 text-left text-sm text-foreground/80 transition-colors duration-150 hover:mail-hover-surface hover:text-foreground max-md:min-h-[44px] touch-manipulation',
              selectedFolderId === folder.id && 'mail-selected-surface font-medium text-foreground',
              draggedOverFolderId === folder.id &&
                'bg-primary/12 ring-2 ring-primary/30 ring-offset-1',
              level > 0 && 'ml-4'
            )}
          >
            {folderIcons[folder.role] || folderIcons.custom}
            <span className="flex-1 truncate">{folderName}</span>
            {folder.unreadCount > 0 && (
              <span
                className={cn(
                  'flex items-center justify-center rounded-full px-2 min-w-[24px] h-5 text-[11px] font-semibold tabular-nums whitespace-nowrap',
                  selectedFolderId === folder.id
                    ? 'bg-primary text-primary-foreground shadow-sm'
                    : 'border border-border/80 bg-card/80 text-muted-foreground'
                )}
              >
                {folder.unreadCount > 999 ? '999+' : folder.unreadCount}
              </span>
            )}
          </button>
        </div>
        {hasChildren && !isFolderCollapsed && (
          <div className="ml-4">
            {folder.children.map((child) => renderFolderItem(child, level + 1))}
          </div>
        )}
      </div>
    );
  };

  const selectedFolderIsCustom = useMemo(() => {
    if (!selectedFolderId) return false;
    const containsSelected = (folder: Folder & { children?: Folder[] }): boolean =>
      folder.id === selectedFolderId || (folder.children ?? []).some(containsSelected);
    return customFolders.some(containsSelected);
  }, [selectedFolderId, customFolders]);

  const isCustomFoldersVisible = showCustomFolders || selectedFolderIsCustom;

  if (isCollapsed && !isMobile) {
    return (
      <aside className="mail-sidebar-surface flex h-full w-16 flex-col border-r border-border">
        <div className="border-b border-border p-2">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setIsCollapsed(false)}
            title={t('openMenu')}
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
        <div className="flex-1 overflow-auto p-2">
          <nav className="space-y-2">
            {[...systemFolders, ...(isCustomFoldersVisible ? customFolders : [])].map((folder) => {
              const renderCollapsedFolder = (f: Folder & { children?: Folder[] }) => (
                <div key={f.id}>
                  <button
                    onClick={() => {
                      if (f.role !== 'custom') {
                        setShowCustomFolders(false);
                      }
                      onFolderSelect(f.id);
                    }}
                    className={cn(
                      'flex w-full items-center justify-center rounded-xl p-2 text-sm text-foreground/75 transition-colors hover:mail-hover-surface hover:text-foreground',
                      selectedFolderId === f.id &&
                        'mail-selected-surface mail-border-strong border font-medium text-foreground',
                      draggedOverFolderId === f.id &&
                        'bg-primary/12 ring-2 ring-primary/30 ring-offset-1 scale-105'
                    )}
                    title={getFolderName(f)}
                  >
                    {folderIcons[f.role] || folderIcons.custom}
                  </button>
                  {f.children && f.children.length > 0 && (
                    <div className="ml-2">
                      {f.children.map((child) => renderCollapsedFolder(child))}
                    </div>
                  )}
                </div>
              );
              return renderCollapsedFolder(folder);
            })}
            {customFolders.length > 0 && (
              <button
                onClick={() => setShowCustomFolders((prev) => !prev)}
                className="flex w-full items-center justify-center rounded-xl p-2 text-sm text-muted-foreground transition-colors hover:mail-hover-surface hover:text-foreground"
                title={isCustomFoldersVisible ? t('showLessFolders') : t('showMoreFolders')}
              >
                {isCustomFoldersVisible ? (
                  <ChevronUp className="h-4 w-4" />
                ) : (
                  <ChevronDown className="h-4 w-4" />
                )}
              </button>
            )}
            {onOpenScheduled && (
              <button
                onClick={onOpenScheduled}
                className="flex w-full items-center justify-center rounded-xl p-2 text-sm text-foreground/75 transition-colors hover:mail-hover-surface hover:text-foreground"
                title={t('scheduled')}
                aria-label={t('scheduled')}
              >
                <Clock className="h-4 w-4" />
              </button>
            )}
          </nav>
        </div>
      </aside>
    );
  }

  return (
    <aside
      className={`
      mail-sidebar-surface flex h-full flex-col border-r border-border
      ${isMobile ? 'w-full' : 'w-[232px]'}
    `}
    >
      {isMobile && (
        <div className="border-b border-border p-3 flex items-center justify-between">
          <h1 className="text-lg font-bold">{t('menuHeading')}</h1>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] touch-manipulation"
            aria-label={t('closeMenuAria')}
          >
            <X className="h-6 w-6" />
          </Button>
        </div>
      )}
      <div className="border-b border-border p-3">
        <div className="mb-4 flex items-start justify-between gap-2">
          <div className="min-w-0">
            {!isMobile && (
              <div className="flex items-center gap-2 text-foreground">
                <img
                  src="/icons/mail-icon.png"
                  alt={t('appHeading')}
                  className="h-5 w-5 flex-shrink-0"
                />
                <h1 className="text-lg font-bold">{t('appHeading')}</h1>
              </div>
            )}
          </div>
          {!isMobile && (
            <Button
              variant="ghost"
              size="icon"
              className="rounded-control text-muted-foreground hover:mail-hover-surface hover:text-foreground"
              onClick={() => setIsCollapsed(true)}
              title={t('closeMenu')}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
          )}
        </div>
        <Button
          className="w-full rounded-control max-md:min-h-[44px] touch-manipulation font-semibold shadow-none hover:shadow-none"
          onClick={onCompose}
          aria-label={t('compose')}
        >
          {t('compose')}
        </Button>
      </div>
      <div className="flex-1 overflow-auto">
        <nav className="space-y-1 p-2 pt-2">
          {systemFolders.map((folder) => renderFolderItem(folder))}
          {customFolders.length > 0 && (
            <>
              {isCustomFoldersVisible && customFolders.map((folder) => renderFolderItem(folder))}
              <button
                onClick={() => setShowCustomFolders((prev) => !prev)}
                className="flex w-full items-center gap-2 rounded-control px-3 py-2 text-left text-sm text-muted-foreground transition-colors duration-150 hover:mail-hover-surface hover:text-foreground"
              >
                {isCustomFoldersVisible ? (
                  <ChevronUp className="h-4 w-4" />
                ) : (
                  <ChevronDown className="h-4 w-4" />
                )}
                <span>{isCustomFoldersVisible ? t('showLessFolders') : t('showMoreFolders')}</span>
              </button>
            </>
          )}
          {onOpenScheduled && (
            <button
              onClick={onOpenScheduled}
              className="flex w-full items-center gap-3 rounded-control px-3 py-2.5 text-left text-sm text-foreground/80 transition-colors duration-150 hover:mail-hover-surface hover:text-foreground"
            >
              <Clock className="h-4 w-4" />
              <span className="flex-1 truncate">{t('scheduled')}</span>
            </button>
          )}
        </nav>
      </div>
      <MailboxQuotaIndicator quota={quota} />
    </aside>
  );
}
