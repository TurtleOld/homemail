/**
 * Search input and URL synchronization.
 *
 * A delayed URL update from the client's own `router.replace` must not
 * overwrite text typed after that navigation started, while external
 * navigation such as Back/Forward still updates the input.
 */

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMailSearchUrl } from '@/lib/use-mail-search-url';

const LIST_STATE = { folderId: 'inbox', presentation: 'flat' as const };

/**
 * Builds a router mock recording replacements.
 *
 * Returns:
 *   Router whose `replace` records every href.
 */
function createRouter() {
  return { replace: vi.fn<(href: string, options?: { scroll?: boolean }) => void>() };
}

/**
 * Extracts the query value of a mail list href.
 *
 * Args:
 *   href: Href handed to `router.replace`.
 *
 * Returns:
 *   The `q` parameter of the href.
 */
function queryOf(href: string): string {
  return new URL(href, 'https://app.example.test').searchParams.get('q') ?? '';
}

/**
 * Builds the hook props for one render.
 *
 * Args:
 *   searchParamsValue: Current URL query string.
 *   initialSearch: Search the page started with.
 *   router: Router mock of the test.
 *
 * Returns:
 *   Props for `useMailSearchUrl`.
 */
function props(searchParamsValue: string, initialSearch: string, router: ReturnType<typeof createRouter>) {
  return {
    searchParamsValue,
    initialSearch,
    listState: LIST_STATE,
    locale: 'ru',
    selectedMessageId: null,
    router,
  };
}

describe('useMailSearchUrl', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores a delayed own URL update instead of overwriting newer input', () => {
    const router = createRouter();
    const { result, rerender } = renderHook(
      ({ searchParamsValue, initialSearch }) =>
        useMailSearchUrl(props(searchParamsValue, initialSearch, router)),
      {
        initialProps: { searchParamsValue: '', initialSearch: '' },
      }
    );

    act(() => {
      result.current.setSearchQuery('body:"invoice"');
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const firstHref = router.replace.mock.calls[0]![0];
    expect(queryOf(firstHref)).toBe('body:"invoice"');

    act(() => {
      result.current.setSearchQuery('body:"invoice" size:>1MB');
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const secondHref = router.replace.mock.calls[1]![0];
    expect(queryOf(secondHref)).toBe('body:"invoice" size:>1MB');

    // The first replace reaches the URL only now, after the debounce moved on.
    rerender({
      searchParamsValue: new URL(firstHref, 'https://app.example.test').search.slice(1),
      initialSearch: '',
    });

    expect(result.current.searchQuery).toBe('body:"invoice" size:>1MB');
  });

  it('writes A back after A -> B -> A when the B echo arrives late', () => {
    const router = createRouter();
    const { result, rerender } = renderHook(
      ({ searchParamsValue }) => useMailSearchUrl(props(searchParamsValue, 'A', router)),
      {
        initialProps: { searchParamsValue: 'q=A' },
      }
    );

    act(() => {
      result.current.setSearchQuery('B');
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(queryOf(router.replace.mock.calls[0]![0])).toBe('B');

    act(() => {
      result.current.setSearchQuery('A');
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(router.replace).toHaveBeenCalledTimes(1);

    // The delayed echo of B reaches the URL while the input is back on A.
    rerender({ searchParamsValue: 'q=B' });

    expect(result.current.searchQuery).toBe('A');
    expect(router.replace).toHaveBeenCalledTimes(2);
    expect(queryOf(router.replace.mock.calls[1]![0])).toBe('A');
  });

  it('keeps the input on Back/Forward and ignores a late own echo', () => {
    const router = createRouter();
    const { result, rerender } = renderHook(
      ({ searchParamsValue }) => useMailSearchUrl(props(searchParamsValue, 'start', router)),
      {
        initialProps: { searchParamsValue: 'q=start' },
      }
    );

    act(() => {
      result.current.setSearchQuery('B');
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(queryOf(router.replace.mock.calls[0]![0])).toBe('B');

    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    rerender({ searchParamsValue: 'q=A' });

    expect(result.current.searchQuery).toBe('A');
    expect(router.replace).toHaveBeenCalledTimes(1);

    rerender({ searchParamsValue: 'q=B' });

    expect(result.current.searchQuery).toBe('A');
  });

  it('does not rewrite the old debounced query after Back navigation settles', () => {
    const router = createRouter();
    const { result, rerender } = renderHook(
      ({ searchParamsValue }) => useMailSearchUrl(props(searchParamsValue, 'A', router)),
      {
        initialProps: { searchParamsValue: 'q=A' },
      }
    );

    act(() => {
      result.current.setSearchQuery('B');
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    rerender({ searchParamsValue: 'q=B' });
    expect(result.current.searchQuery).toBe('B');

    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    rerender({ searchParamsValue: 'q=A' });
    expect(result.current.searchQuery).toBe('A');

    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(router.replace).toHaveBeenCalledTimes(1);
  });

  it('re-arms URL updates when the user types again right after Back', () => {
    const router = createRouter();
    const { result, rerender } = renderHook(
      ({ searchParamsValue }) => useMailSearchUrl(props(searchParamsValue, 'B', router)),
      {
        initialProps: { searchParamsValue: 'q=B' },
      }
    );

    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    rerender({ searchParamsValue: 'q=A' });
    expect(result.current.searchQuery).toBe('A');

    act(() => {
      result.current.setSearchQuery('B');
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(router.replace).toHaveBeenCalledTimes(1);
    expect(queryOf(router.replace.mock.calls[0]![0])).toBe('B');
  });

  it('updates the input on external navigation', () => {
    const router = createRouter();
    const { result, rerender } = renderHook(
      ({ searchParamsValue }) =>
        useMailSearchUrl(props(searchParamsValue, '', router)),
      {
        initialProps: { searchParamsValue: '' },
      }
    );

    act(() => {
      result.current.setSearchQuery('typed');
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(router.replace).toHaveBeenCalledTimes(1);

    rerender({ searchParamsValue: 'q=external' });

    expect(result.current.searchQuery).toBe('external');
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(router.replace).toHaveBeenCalledTimes(1);
  });
});
