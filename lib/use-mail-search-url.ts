'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useDebounce } from './hooks';
import {
  buildMailListHref,
  buildMailMessageHref,
  parseMailListUrlState,
  type MailListUrlState,
} from './mail-url-state';

const MAX_PENDING_OWN_PUSHES = 50;

export interface UseMailSearchUrlOptions {
  searchParamsValue: string;
  initialSearch: string;
  listState: Omit<MailListUrlState, 'search'>;
  locale: string;
  selectedMessageId: string | null;
  router: { replace: (href: string, options?: { scroll?: boolean }) => void };
}

/**
 * Keeps the search input and the URL query in sync.
 *
 * Typing updates the URL after a debounce, while Back/Forward updates the
 * input. The URL echo of our own delayed `router.replace` is ignored so it
 * cannot overwrite text typed after that navigation started, and a pushed
 * search is written again whenever the current URL still differs from it.
 *
 * Args:
 *   options: Current URL query, initial search and the rest of the list URL state.
 *
 * Returns:
 *   The live search value, its setter and the debounced value.
 */
export function useMailSearchUrl({
  searchParamsValue,
  initialSearch,
  listState,
  locale,
  selectedMessageId,
  router,
}: UseMailSearchUrlOptions): {
  searchQuery: string;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  debouncedSearch: string;
} {
  const [searchQuery, setSearchQueryState] = useState(initialSearch);
  const debouncedSearch = useDebounce(searchQuery, 400);
  const debouncedSearchRef = useRef(debouncedSearch);
  useEffect(() => {
    debouncedSearchRef.current = debouncedSearch;
  }, [debouncedSearch]);
  const currentUrlSearch = useMemo(
    () => parseMailListUrlState(new URLSearchParams(searchParamsValue)).search,
    [searchParamsValue]
  );
  const pendingOwnSearchPushesRef = useRef<string[]>([]);
  const suppressedSearchRef = useRef<string | null>(null);
  const popStateRef = useRef(false);
  const setSearchQuery = useCallback<Dispatch<SetStateAction<string>>>((next) => {
    // Fresh user input re-arms URL updates after Back/Forward suppressed the
    // previous debounced value.
    suppressedSearchRef.current = null;
    setSearchQueryState(next);
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      popStateRef.current = true;
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    const pending = pendingOwnSearchPushesRef.current;
    const fromPopState = popStateRef.current;
    popStateRef.current = false;

    if (!fromPopState) {
      const ownIndex = pending.indexOf(currentUrlSearch);
      if (ownIndex !== -1) {
        pending.splice(0, ownIndex + 1);
        return;
      }
    }

    // External navigation owns the query now; the old debounced value must not
    // be written back over it before the input settles on the new query.
    suppressedSearchRef.current = debouncedSearchRef.current;
    // URL navigation is an external event; the input has to follow it.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSearchQueryState((current) => (current === currentUrlSearch ? current : currentUrlSearch));
  }, [currentUrlSearch, searchParamsValue]);

  useEffect(() => {
    if (debouncedSearch !== searchQuery) {
      return;
    }
    if (debouncedSearch === currentUrlSearch) {
      suppressedSearchRef.current = null;
      return;
    }
    if (suppressedSearchRef.current === debouncedSearch) {
      return;
    }

    const nextState: MailListUrlState = { ...listState, search: debouncedSearch };
    const href = selectedMessageId
      ? buildMailMessageHref(locale, selectedMessageId, nextState)
      : buildMailListHref(locale, nextState);

    pendingOwnSearchPushesRef.current.push(debouncedSearch);
    if (pendingOwnSearchPushesRef.current.length > MAX_PENDING_OWN_PUSHES) {
      pendingOwnSearchPushesRef.current.shift();
    }
    router.replace(href, { scroll: false });
  }, [currentUrlSearch, debouncedSearch, searchQuery, listState, locale, selectedMessageId, router]);

  return { searchQuery, setSearchQuery, debouncedSearch };
}
