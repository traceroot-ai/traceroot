/**
 * Trace feature hooks
 */
import { useCallback } from "react";
import { useQuery, keepPreviousData, useQueryClient } from "@tanstack/react-query";
import { useSession as useAuthSession } from "@/lib/auth-client";
import { getTraces, getTrace, getSpanIO, tracesExist } from "@/lib/api";
import type { TraceSource } from "@/lib/api/traces";
import { getSessions, getSession, type SessionDetailOptions } from "@/lib/api/sessions";
import { getUsers, type UserQueryOptions } from "@/lib/api/users";
import type { SessionQueryOptions, TraceQueryOptions } from "@/types/api";
import type { TraceApiUser } from "@/lib/api/client";
import { canonicalizeFilters } from "@/features/filters/predicate";

// Composed state hooks
export { useTraceListState } from "./use-trace-list-state";

// Column visibility for the trace list
export { useTraceColumns } from "./use-trace-columns";

// Live trace streaming
export { useTraceStream } from "./use-trace-stream";

/**
 * Canonical React Query key for the paginated traces list. Exported so the
 * hover-prefetch and the useTraces hook key identically — a drift here would
 * silently cache prefetched pages under a key the hook never reads.
 */
export function tracesQueryKey(projectId: string, options: TraceQueryOptions = {}) {
  return [
    "traces",
    projectId,
    options.page,
    options.limit,
    options.search_query,
    options.start_after,
    options.end_before,
    options.user_id,
    options.session_id,
    // Canonical (order-independent) filter key so two equivalent filter sets share
    // one cache entry and hover-prefetch lands under the key the list hook reads.
    canonicalizeFilters(options.filters),
  ] as const;
}

/** Traces are mostly append-only; a short stale window stops redundant refetches
 *  on revisit and lets a hover-prefetched page actually "stick" before navigation. */
export const TRACES_LIST_STALE_TIME_MS = 30_000;

/**
 * Hook for fetching paginated traces list
 */
export function useTraces(
  projectId: string,
  options: TraceQueryOptions = {},
  queryOptions: {
    staleTime?: number;
    refetchInterval?: number | false | ((query: unknown) => number | false);
  } = {},
) {
  const { data: authSession, isPending } = useAuthSession();
  const sessionReady = !isPending && !!authSession?.user;
  const user: TraceApiUser | undefined = authSession?.user
    ? { id: authSession.user.id, email: authSession.user.email }
    : undefined;
  return useQuery({
    queryKey: tracesQueryKey(projectId, options),
    queryFn: () => getTraces(projectId, "", options, user),
    enabled: sessionReady && !!projectId,
    placeholderData: keepPreviousData,
    staleTime: TRACES_LIST_STALE_TIME_MS,
    ...queryOptions,
  });
}

/**
 * Lightweight probe: has this project ever ingested any traces?
 * Bypasses retention gating (returns a boolean, not trace data).
 */
export function useTracesExist(
  projectId: string,
  queryOptions: {
    refetchInterval?: number | false | ((query: unknown) => number | false);
  } = {},
) {
  const { data: authSession, isPending } = useAuthSession();
  const sessionReady = !isPending && !!authSession?.user;
  const user: TraceApiUser | undefined = authSession?.user
    ? { id: authSession.user.id, email: authSession.user.email }
    : undefined;
  return useQuery({
    queryKey: ["traces-exist", projectId],
    queryFn: () => tracesExist(projectId, user),
    enabled: sessionReady && !!projectId,
    staleTime: Infinity,
    ...queryOptions,
  });
}

/**
 * Fetch-once policy for a trace detail. The SSE stream merges new spans into this
 * query's cache, so a window-focus refetch only re-downloads a trace the view already
 * holds — tens of MB for a large one — and a completed trace never changes at all.
 * An explicit invalidate (cross-tab sync, a deliberate refresh) still refetches.
 */
export const TRACE_DETAIL_QUERY_OPTIONS = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
} as const;

/**
 * Hook for fetching a single trace with its spans
 */
export function useTrace(projectId: string, traceId: string, enabled: boolean = true) {
  const { data: authSession, isPending } = useAuthSession();
  const sessionReady = !isPending && !!authSession?.user;
  const user: TraceApiUser | undefined = authSession?.user
    ? { id: authSession.user.id, email: authSession.user.email }
    : undefined;
  return useQuery({
    queryKey: traceQueryKey(projectId, traceId),
    queryFn: () => getTrace(projectId, traceId, "", user),
    enabled: sessionReady && enabled,
    ...TRACE_DETAIL_QUERY_OPTIONS,
  });
}

// Per-span I/O is cached for 5 minutes: the blobs are immutable once a span
// completes, and this lets a hover-prefetch satisfy the subsequent click
// without a refetch. Shared by useSpanIO and the SpanTreeView hover prefetch.
export const SPAN_IO_STALE_TIME_MS = 5 * 60 * 1000;

/**
 * React Query key for a single span's lazily-fetched I/O. Exported so the
 * SpanTreeView hover-prefetch and the useSpanIO hook key identically.
 */
export function spanIOQueryKey(projectId: string, traceId: string, spanId: string) {
  return ["span-io", projectId, traceId, spanId] as const;
}

/**
 * React Query key for one trace's detail. Source is part of the key because a
 * detector self-trace and a customer trace can share neither id nor cache entry.
 *
 * Exported so every reader and writer keys identically: the live SSE stream
 * merges incoming spans with an exact-match setQueryData, so a key that differs
 * by even one element makes every span event a silent no-op — the view then only
 * refreshes on trace_complete, because invalidateQueries matches by prefix.
 */
export function traceQueryKey(projectId: string, traceId: string, source?: TraceSource) {
  return ["trace", projectId, traceId, source ?? null] as const;
}

/**
 * Hook for lazily fetching a single span's full I/O (input/output/metadata).
 * Only fetches when spanId is provided (i.e. the user selected a span); the
 * trace-detail skeleton no longer ships per-span I/O.
 */
export function useSpanIO(projectId: string, traceId: string, spanId: string | null) {
  const { data: authSession, isPending } = useAuthSession();
  const sessionReady = !isPending && !!authSession?.user;
  const user: TraceApiUser | undefined = authSession?.user
    ? { id: authSession.user.id, email: authSession.user.email }
    : undefined;
  return useQuery({
    queryKey: spanIOQueryKey(projectId, traceId, spanId ?? ""),
    queryFn: () => getSpanIO(projectId, traceId, spanId!, user),
    enabled: sessionReady && !!spanId,
    staleTime: SPAN_IO_STALE_TIME_MS,
  });
}

/**
 * Hook for fetching paginated users list
 */
export function useUsers(projectId: string, options: UserQueryOptions = {}) {
  const { data: authSession, isPending } = useAuthSession();
  const sessionReady = !isPending && !!authSession?.user;
  const user: TraceApiUser | undefined = authSession?.user
    ? { id: authSession.user.id, email: authSession.user.email }
    : undefined;
  return useQuery({
    queryKey: [
      "users",
      projectId,
      options.page,
      options.limit,
      options.search_query,
      options.start_after,
      options.end_before,
    ],
    queryFn: () => getUsers(projectId, options, user),
    enabled: sessionReady && !!projectId,
  });
}

/**
 * Hook for fetching paginated sessions list
 */
export function useSessions(projectId: string, options: SessionQueryOptions = {}) {
  const { data: authSession, isPending } = useAuthSession();
  const sessionReady = !isPending && !!authSession?.user;
  const user: TraceApiUser | undefined = authSession?.user
    ? { id: authSession.user.id, email: authSession.user.email }
    : undefined;
  return useQuery({
    queryKey: [
      "sessions",
      projectId,
      options.page,
      options.limit,
      options.search_query,
      options.start_after,
      options.end_before,
    ],
    queryFn: () => getSessions(projectId, options, user),
    enabled: sessionReady && !!projectId,
  });
}

/**
 * Returns a function that warms an adjacent traces page into the React Query
 * cache. Wire to hover/focus of the pagination prev/next buttons so the click
 * lands on a cache hit. No-op until auth + projectId are ready.
 */
export function usePrefetchTraces(projectId: string) {
  const queryClient = useQueryClient();
  const { data: authSession } = useAuthSession();
  const user: TraceApiUser | undefined = authSession?.user
    ? { id: authSession.user.id, email: authSession.user.email }
    : undefined;

  return useCallback(
    (options: TraceQueryOptions = {}) => {
      if (!projectId || !user) return;
      queryClient.prefetchQuery({
        queryKey: tracesQueryKey(projectId, options),
        queryFn: () => getTraces(projectId, "", options, user),
        staleTime: TRACES_LIST_STALE_TIME_MS,
      });
    },
    // `user` is a fresh object literal each render; key off its stable id/email
    // so the callback isn't rebuilt every render.
    [queryClient, projectId, user?.id, user?.email], // eslint-disable-line react-hooks/exhaustive-deps
  );
}

/**
 * Hook for fetching a single session detail
 */
export function useSession(
  projectId: string,
  sessionId: string,
  options: SessionDetailOptions = {},
  enabled: boolean = true,
) {
  const { data: authSession, isPending } = useAuthSession();
  const sessionReady = !isPending && !!authSession?.user;
  const user: TraceApiUser | undefined = authSession?.user
    ? { id: authSession.user.id, email: authSession.user.email }
    : undefined;
  return useQuery({
    queryKey: ["session", projectId, sessionId, options.start_after, options.end_before],
    queryFn: () => getSession(projectId, sessionId, options, user),
    enabled: sessionReady && enabled,
  });
}
