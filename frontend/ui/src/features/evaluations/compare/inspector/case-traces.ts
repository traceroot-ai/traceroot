import * as React from "react";
import { useTrace } from "@/features/traces/hooks";
import type { TraceDetail } from "@/types/api";
import { buildEvalTrace } from "../../eval-trace";
import type { ResultRow, RunDetail } from "../../types";
import { useTraceMissing } from "../../use-trace-missing";

/** What one run of the pair has to show as its trace of the case. */
export type CaseTrace =
  /** The run has no result for the case. */
  | { kind: "no_result" }
  /** The result reported no trace: rebuilt from the result itself, as run detail does. */
  | { kind: "reconstructed"; trace: TraceDetail }
  /** The trace the result reported can't be found (expired, or not ingested yet): the
   *  result rebuilt in its place, as run detail shows it (see `useTraceMissing`). */
  | { kind: "missing"; traceId: string; trace: TraceDetail }
  /** The result's own trace: loading, loaded, or failed for another reason (`error`, set
   *  only while there is no trace to show). */
  | { kind: "reported"; traceId: string; trace: TraceDetail | undefined; error: unknown };

/** One run's trace of the case, from its result and the state of that trace's fetch. */
export function caseTrace(
  result: ResultRow | undefined,
  run: RunDetail,
  fetched: { data?: TraceDetail; error: unknown; missing: boolean },
): CaseTrace {
  if (!result) return { kind: "no_result" };
  if (!result.traceId) return { kind: "reconstructed", trace: buildEvalTrace(result, run) };
  if (fetched.missing) {
    return { kind: "missing", traceId: result.traceId, trace: buildEvalTrace(result, run) };
  }
  // A failed refetch of a trace already loaded keeps what it had.
  return {
    kind: "reported",
    traceId: result.traceId,
    trace: fetched.data,
    error: fetched.data ? null : (fetched.error ?? null),
  };
}

/** One run's trace of the case, fetched under the trace viewer's own cache key so the panel
 *  showing it doesn't fetch it again; only a result that names a trace fetches one. Returns
 *  the fetch too, for its loading and retry state. */
export function useCaseTrace(projectId: string, result: ResultRow | undefined, run: RunDetail) {
  const fetch = useTrace(projectId, result?.traceId ?? "", !!result?.traceId);
  const missing = useTraceMissing(result?.traceId, fetch);
  const error = useLastError(result?.traceId, fetch);
  const { data } = fetch;
  // Kept from render to render, so the panel's union of the two isn't rebuilt for nothing.
  const trace = React.useMemo(
    () => caseTrace(result, run, { data, error, missing }),
    [result, run, data, error, missing],
  );
  return { fetch, trace };
}

/**
 * The trace's fetch error, kept while it is fetched again. A trace that never loaded loses
 * its error when the fetch starts over (on Try again, or on coming back to the tab), so for
 * that second it would read as loading, and a trace outside the retention window as one
 * that can be tried again. As `useTraceMissing` keeps a missing trace missing.
 */
function useLastError(
  traceId: string | null | undefined,
  query: { error: unknown; isPending: boolean },
): unknown {
  const { error, isPending } = query;
  // Kept in a ref, not state: keeping it is no reason to render again.
  const settled = React.useRef<{ traceId: string; error: unknown } | null>(null);
  React.useEffect(() => {
    if (traceId && !isPending) settled.current = error ? { traceId, error } : null;
  });
  if (error) return error;
  const last = settled.current;
  return isPending && traceId && last?.traceId === traceId ? last.error : null;
}
