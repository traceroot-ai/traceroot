"use client";

import * as React from "react";
import { ApiError } from "@/lib/api/errors";

/**
 * Whether the trace a result reported is missing: the backend can't find it (404), so it
 * either expired under the project's trace retention or hasn't arrived yet, and nothing
 * here can tell which. A missing trace shows the saved result, reconstructed, and says
 * both. Every other failure (server, network, access, the plan's retention gate) isn't
 * one: it goes to the real trace panel, where a failed query has no data, so the panel's
 * own query fetches it again, then shows its own error.
 *
 * Fetching a trace that never loaded again (Try again, stepping back to its result,
 * refocusing the window) clears its 404 and leaves it pending until the answer arrives,
 * or paused while offline. A trace already found missing stays missing through that
 * check, instead of dropping to the panel. Any other answer (the trace, or another
 * failure) forgets it, so the real panel takes over for good: the panel's refetch of a
 * failed trace must not bring the saved result back.
 */
export function useTraceMissing(
  traceId: string | null | undefined,
  query: { error: unknown; isPending: boolean },
): boolean {
  const { error, isPending } = query;
  const notFound = !!traceId && error instanceof ApiError && error.status === 404;
  const [missingTraceIds, setMissingTraceIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );
  React.useEffect(() => {
    if (!traceId || isPending) return;
    const known = missingTraceIds.has(traceId);
    if (notFound && !known) {
      setMissingTraceIds((ids) => new Set(ids).add(traceId));
    } else if (!notFound && known) {
      setMissingTraceIds((ids) => {
        const next = new Set(ids);
        next.delete(traceId);
        return next;
      });
    }
  }, [notFound, traceId, missingTraceIds, isPending]);
  return notFound || (!!traceId && missingTraceIds.has(traceId) && isPending);
}
