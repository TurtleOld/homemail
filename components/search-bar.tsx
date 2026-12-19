'use client';

import { useState, useRef, useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Search, X, HelpCircle, Bookmark, BookmarkCheck, Trash2 } from 'lucide-react';
import { FilterQueryParser } from '@/lib/filter-parser';
import type { QuickFilterType, FilterGroup, SavedFilter } from '@/lib/types';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

async function getSavedFilters(): Promise<SavedFilter[]> {
  const res = await fetch('/api/mail/filters');
  if (!res.ok) {
    return [];
  }
  return res.json();
}

async function saveSearchQuery(name: string, query: string): Promise<SavedFilter> {
  const res = await fetch('/api/mail/filters', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, query }),
  });
  if (!res.ok) {
    throw new Error('save-search-failed');
  }
  return res.json();
}

async function deleteSearchQuery(id: string): Promise<void> {
  const res = await fetch(`/api/mail/filters?id=${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    throw new Error('Failed to delete search');
  }
}

interface SearchBarProps {
  value: string;
  onChange: (value: string) => void;
  onFilterChange?: (quickFilter?: QuickFilterType, filterGroup?: FilterGroup) => void;
  placeholder?: string;
  className?: string;
}

export function SearchBar({
  value,
  onChange,
  onFilterChange,
  placeholder,
  className,
}: SearchBarProps) {
  const t = useTranslations('searchBar');
  const [showHelp, setShowHelp] = useState(false);
  const [showSaveDialog, setShowSaveDialog] = useState(false);
  const [saveName, setSaveName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const onFilterChangeRef = useRef(onFilterChange);
  const mountedRef = useRef(false);

  useEffect(() => {
    onFilterChangeRef.current = onFilterChange;
  }, [onFilterChange]);
  const queryClient = useQueryClient();

  const { data: savedFilters = [] } = useQuery({
    queryKey: ['saved-filters'],
    queryFn: getSavedFilters,
    staleTime: 60000,
  });

  const saveMutation = useMutation({
    mutationFn: () =>
      saveSearchQuery(
        saveName || t('defaultSearchName', { date: new Date().toLocaleDateString() }),
        value
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['saved-filters'] });
      setShowSaveDialog(false);
      setSaveName('');
    },
    onError: () => {
      toast.error(t('saveError'));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: deleteSearchQuery,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['saved-filters'] });
    },
    onError: () => {
      toast.error(t('deleteSavedError'));
    },
  });

  const matchedFilter = savedFilters.find((f) => f.query === value);

  useEffect(() => {
    const callback = onFilterChangeRef.current;
    if (!callback) return;
    if (!mountedRef.current) {
      mountedRef.current = true;
      if (!value) return;
    }
    if (!value) {
      callback(undefined, undefined);
      return;
    }
    if (!FilterQueryParser.isStructured(value)) {
      callback(undefined, undefined);
      return;
    }
    const parsed = FilterQueryParser.parse(value);
    callback(parsed.quickFilter, parsed.filterGroup);
  }, [value]);

  useEffect(() => {
    if (!showHelp) return;
    const handlePointerDown = (event: Event) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setShowHelp(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setShowHelp(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showHelp]);

  const handleChange = (newValue: string) => {
    onChange(newValue);
  };

  const handleClear = () => {
    onChange('');
    if (onFilterChange) {
      onFilterChange(undefined, undefined);
    }
  };

  return (
    <div ref={rootRef} className={`relative ${className || ''}`} role="search">
      <div className="relative flex items-center">
        <Search className="absolute left-3 h-4 w-4 text-muted-foreground" />
        <Input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(e) => handleChange(e.target.value)}
          placeholder={placeholder ?? t('placeholder')}
          className={`h-10 rounded-lg border-border bg-background pl-10 text-foreground shadow-none placeholder:text-muted-foreground focus-visible:ring-primary/30 focus-visible:ring-offset-0 max-md:text-sm ${
            value ? 'pr-32' : 'pr-24'
          }`}
          data-mail-search
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              handleClear();
            }
          }}
        />
        {value && (
          <>
            {!matchedFilter && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setShowSaveDialog(true)}
                className="absolute right-20 h-7 w-7 rounded-lg p-0 text-muted-foreground hover:mail-hover-surface hover:text-foreground"
                title={t('saveSearch')}
                aria-label={t('saveSearch')}
              >
                <Bookmark className="h-4 w-4 max-md:h-3 max-md:w-3" />
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={handleClear}
              className="absolute right-10 h-7 w-7 rounded-lg p-0 text-muted-foreground hover:mail-hover-surface hover:text-foreground"
              aria-label={t('cancel')}
            >
              <X className="h-4 w-4 max-md:h-3 max-md:w-3" />
            </Button>
          </>
        )}
        {!value && (
          <kbd
            className="pointer-events-none absolute right-10 hidden min-w-6 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-center font-mono text-[11px] text-muted-foreground sm:inline-block"
            aria-label={t('slashHint')}
          >
            /
          </kbd>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="absolute right-2 h-7 w-7 rounded-lg p-0 text-muted-foreground hover:mail-hover-surface hover:text-foreground"
              title={t('helpAndSaved')}
              aria-label={t('helpAndSaved')}
            >
              <HelpCircle className="h-4 w-4 max-md:h-3 max-md:w-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-64 rounded-xl border-border bg-popover p-1 shadow-lg"
          >
            {savedFilters.length > 0 && (
              <>
                <div className="px-3 py-2 text-xs font-medium text-muted-foreground">
                  {t('savedSearches')}
                </div>
                {savedFilters.map((filter) => (
                  <div key={filter.id} className="flex items-center">
                    <DropdownMenuItem
                      onClick={() => {
                        onChange(filter.query);
                        setShowHelp(false);
                      }}
                      className="flex-1 cursor-pointer rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
                    >
                      <BookmarkCheck className="h-4 w-4 mr-2" />
                      <span className="truncate">{filter.name}</span>
                    </DropdownMenuItem>
                    <button
                      type="button"
                      title={t('deleteSavedSearch')}
                      aria-label={t('deleteSavedSearch')}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        deleteMutation.mutate(filter.id);
                      }}
                      className="rounded-lg p-2 text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
                <div className="my-1 border-t border-border/70" />
              </>
            )}
            <DropdownMenuItem
              onClick={() => setShowHelp(!showHelp)}
              className="rounded-lg px-3 py-2 text-foreground focus:bg-[hsl(var(--surface-selected))]"
            >
              <HelpCircle className="h-4 w-4 mr-2" />
              {t('helpMenuItem')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {showHelp && (
        <div className="absolute left-0 right-0 top-full z-50 mt-2 rounded-xl border border-border bg-popover p-4 shadow-lg max-md:p-2 max-md:text-xs">
          <h3 className="font-semibold mb-2 max-md:text-sm">{t('helpTitle')}</h3>
          <div className="space-y-3 text-sm text-muted-foreground max-md:text-xs">
            <div>
              <strong>{t('quickFiltersLabel')}</strong>
              <ul className="list-disc list-inside ml-2 mt-1 space-y-1">
                <li>
                  <code>is:unread</code> - {t('help.unread')}
                </li>
                <li>
                  <code>is:read</code> - {t('help.read')}
                </li>
                <li>
                  <code>has:attachment</code> - {t('help.hasAttachment')}
                </li>
                <li>
                  <code>is:starred</code> - {t('help.starred')}
                </li>
                <li>
                  <code>is:important</code> - {t('help.important')}
                </li>
              </ul>
            </div>
            <div>
              <strong>{t('fieldsLabel')}</strong>
              <ul className="list-disc list-inside ml-2 mt-1 space-y-1">
                <li>
                  <code>from:email@example.com</code> - {t('help.fromField')}
                </li>
                <li>
                  <code>subject:&quot;{t('help.subjectExampleValue')}&quot;</code> -{' '}
                  {t('help.subjectField')}
                </li>
                <li>
                  <code>body:&quot;{t('help.subjectExampleValue')}&quot;</code> -{' '}
                  {t('help.bodyField')}
                </li>
                <li>
                  <code>size:&gt;1MB</code> - {t('help.sizeField')}
                </li>
                <li>
                  <code>-from:spam@example.com</code> - {t('help.excludeSender')}
                </li>
                <li>
                  <code>after:2026-01-01</code> - {t('help.afterDate')}
                </li>
                <li>
                  <code>before:2026-12-31</code> - {t('help.beforeDate')}
                </li>
              </ul>
            </div>
            <div>
              <strong>{t('examplesLabel')}</strong>
              <ul className="list-disc list-inside ml-2 mt-1 space-y-1">
                <li>
                  <code>from:amazon subject:&quot;order&quot;</code>
                </li>
                <li>
                  <code>has:attachment after:2026-01-01</code>
                </li>
                <li>
                  <code>body:&quot;invoice&quot;</code> - {t('help.exampleBody')}
                </li>
                <li>
                  <code>-folder:spam</code> - {t('help.exampleExcludeFolder')}
                </li>
                <li>
                  <code>-from:spam@example.com</code> - {t('help.excludeSender')}
                </li>
              </ul>
            </div>
          </div>
        </div>
      )}
      {showSaveDialog && (
        <div className="absolute left-0 right-0 top-full z-50 mt-2 rounded-xl border border-border bg-popover p-4 shadow-lg">
          <h3 className="font-semibold mb-2">{t('saveDialog')}</h3>
          <Input
            value={saveName}
            onChange={(e) => setSaveName(e.target.value)}
            placeholder={t('searchNamePlaceholder')}
            className="mb-2 rounded-lg border-border bg-background"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && saveName.trim()) {
                saveMutation.mutate();
              } else if (e.key === 'Escape') {
                setShowSaveDialog(false);
              }
            }}
            autoFocus
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={() => saveMutation.mutate()}
              disabled={!saveName.trim() || saveMutation.isPending}
              className="rounded-xl"
            >
              {t('save')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="rounded-xl"
              onClick={() => {
                setShowSaveDialog(false);
                setSaveName('');
              }}
            >
              {t('cancel')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
