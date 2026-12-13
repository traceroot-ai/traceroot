/**
 * Hook for managing pagination state synchronized with URL parameters.
 * This allows pagination state to persist across page refresh and be shareable.
 *
 * URL params: page_index (0-indexed), page_limit (items per page)
 */
import { useState, useCallback, useEffect, useRef } from "react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";

interface UseUrlPaginationReturn {
  page: number;
  limit: number;
  goToPage: (page: number) => void;
  setLimit: (limit: number) => void;
  resetPage: () => void;
  resetPageState: () => void;
  clampToTotal: (total: number) => void;
}

const DEFAULT_PAGE = 0;
const DEFAULT_LIMIT = 50;
// The list routes cap `limit` server-side (`Math.min(Math.max(raw, 1), 200)`) and echo
// the capped value back in `meta`, so a larger `page_limit` is silently not honoured.
// Holding one client-side would request a page size that never arrives and, worse, make
// `clampToTotal` divide `total` by it — sending pages that are valid under the size the
// server actually serves back to an earlier page.
const MAX_LIMIT = 200;

/** Normalize a requested page size to what the API will actually serve. */
function clampLimit(limit: number): number {
  return Math.min(limit, MAX_LIMIT);
}

// Reject NaN, Infinity, and out-of-range values so a hand-edited URL like
// `?page_limit=0` or `?page_index=-2` falls back to defaults instead of
// propagating to the API request and the pagination component.
function parseUrlInt(raw: string | null, fallback: number, min: number): number {
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function useUrlPagination(defaultLimit = DEFAULT_LIMIT): UseUrlPaginationReturn {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const initialPage = parseUrlInt(searchParams.get("page_index"), DEFAULT_PAGE, 0);
  const initialLimit = clampLimit(parseUrlInt(searchParams.get("page_limit"), defaultLimit, 1));

  const [page, setPageState] = useState(initialPage);
  const [limit, setLimitState] = useState(initialLimit);

  // The query string of our latest write until the URL catches up, null otherwise.
  // Holding the value rather than a flag means a write that never reaches the URL
  // (superseded by a newer one) can't make the sync effect skip an unrelated change.
  const pendingQuery = useRef<string | null>(null);

  // Sync state from URL when URL changes (e.g., browser back/forward)
  useEffect(() => {
    // Skip if this is our own programmatic update
    const ownWrite = pendingQuery.current === searchParams.toString();
    pendingQuery.current = null;
    if (ownWrite) return;

    setPageState(parseUrlInt(searchParams.get("page_index"), DEFAULT_PAGE, 0));
    setLimitState(clampLimit(parseUrlInt(searchParams.get("page_limit"), defaultLimit, 1)));
  }, [searchParams, defaultLimit]);

  // Update URL with current pagination state
  const updateUrl = useCallback(
    (newPage: number, newLimit: number) => {
      const params = new URLSearchParams(searchParams.toString());

      // Only add to URL if not default values (keeps URL cleaner)
      if (newPage !== DEFAULT_PAGE) {
        params.set("page_index", String(newPage));
      } else {
        params.delete("page_index");
      }

      if (newLimit !== DEFAULT_LIMIT) {
        params.set("page_limit", String(newLimit));
      } else {
        params.delete("page_limit");
      }

      // Nothing to write if the URL already has, or is already on its way to, this query
      // (the current page or size submitted again). Compare with the pending write first:
      // searchParams is stale until that navigation commits.
      const query = params.toString();
      if (query === (pendingQuery.current ?? searchParams.toString())) return;

      pendingQuery.current = query;
      router.replace(`${pathname}?${query}`, { scroll: false });
    },
    [searchParams, router, pathname],
  );

  const goToPage = useCallback(
    (newPage: number) => {
      setPageState(newPage);
      updateUrl(newPage, limit);
    },
    [limit, updateUrl],
  );

  const setLimit = useCallback(
    (requestedLimit: number) => {
      const newLimit = clampLimit(requestedLimit);
      setLimitState(newLimit);
      setPageState(DEFAULT_PAGE); // Reset to first page when changing limit
      updateUrl(DEFAULT_PAGE, newLimit);
    },
    [updateUrl],
  );

  const resetPage = useCallback(() => {
    setPageState((currentPage) => {
      if (currentPage !== DEFAULT_PAGE) {
        updateUrl(DEFAULT_PAGE, limit);
        return DEFAULT_PAGE;
      }
      return currentPage;
    });
  }, [limit, updateUrl]);

  // Reset only the page STATE to the first page, WITHOUT writing the URL — for callers
  // (e.g. filters) that reset page_index inside their own single URL mutation, so a
  // second write here can't clobber it from a stale searchParams closure.
  const resetPageState = useCallback(() => setPageState(DEFAULT_PAGE), []);

  // Pull the page back inside a result set that has shrunk. Deleting the rows on the
  // last page — or deep-linking `?page_index=` past the end — otherwise leaves the
  // page pointing past the data: an empty table that reads as "nothing here" for a
  // list that still has earlier pages. Call it from the consumer once `total` is
  // known; a total of 0 is left alone (an empty list has no page to clamp to, and
  // it's also what an in-flight or errored query reports).
  const clampToTotal = useCallback(
    (total: number) => {
      if (!Number.isFinite(total) || total <= 0) return;
      const lastPage = Math.max(0, Math.ceil(total / limit) - 1);
      if (page > lastPage) goToPage(lastPage);
    },
    [page, limit, goToPage],
  );

  return {
    page,
    limit,
    goToPage,
    setLimit,
    resetPage,
    resetPageState,
    clampToTotal,
  };
}
