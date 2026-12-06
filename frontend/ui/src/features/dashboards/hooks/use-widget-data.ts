import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useTraceApiUser } from "@/lib/hooks/use-trace-api-user";
import * as api from "../api";
import {
  isSpecComplete,
  parseSpec,
  type TimeRange,
  type WidgetFieldValue,
  type WidgetQueryResult,
  type WidgetSpec,
} from "../types";

export function useWidgetSchema(projectId: string) {
  const { user, sessionReady } = useTraceApiUser();

  return useQuery({
    queryKey: ["widget-schema", projectId],
    queryFn: () => api.fetchWidgetSchema(projectId, user),
    enabled: sessionReady && !!projectId,
    staleTime: 5 * 60 * 1000,
  });
}

const MINUTE = 60_000;

// Relative presets recompute end="now" on every page mount, so raw
// millisecond bounds would mint a fresh cache key per visit and refire every
// widget query. Flooring the window to the minute (the same keying the
// server's distinct-values cache uses) keeps keys stable within a minute, and
// the matching staleTime serves those remounts from cache with zero requests.
// Cost: charts lag "now" by up to 60s — the right trade for a dashboard.
// A sub-minute custom window floors to an empty range; keep it one minute
// wide rather than compiling an end<=start query the backend rejects.
export function quantizeRange(range: TimeRange): TimeRange {
  const start = Math.floor(range.start.getTime() / MINUTE) * MINUTE;
  const end = Math.floor(range.end.getTime() / MINUTE) * MINUTE;
  return { start: new Date(start), end: new Date(Math.max(end, start + MINUTE)) };
}

/**
 * Per-call refetch overrides for {@link useWidgetData}. A dashboard tile keeps
 * the defaults (minute-fresh, refetching on focus); a caller rendering a
 * frozen snapshot of a past query — e.g. the assistant panel's resource cards
 * — pins staleness and switches the event-driven refetches off.
 */
export interface WidgetDataRefetchOptions {
  staleTime?: number;
  refetchOnWindowFocus?: boolean;
  refetchOnReconnect?: boolean;
}

export function useWidgetData(
  projectId: string,
  widgetId: string,
  spec: WidgetSpec,
  range: TimeRange,
  enabled = true,
  refetchOptions: WidgetDataRefetchOptions = {},
) {
  const { user, sessionReady } = useTraceApiUser();
  const floored = quantizeRange(range);

  return useQuery({
    queryKey: [
      "widget-data",
      projectId,
      widgetId,
      JSON.stringify(spec),
      floored.start.getTime(),
      floored.end.getTime(),
    ],
    queryFn: () => api.runWidgetQuery(projectId, spec, floored, user),
    enabled: enabled && sessionReady && !!projectId && !!widgetId,
    retry: 1,
    staleTime: MINUTE,
    placeholderData: keepPreviousData,
    ...refetchOptions,
  });
}

/**
 * Distinct stored values for a string filter field, fetched lazily (only for an
 * enumerable filter, once a field is picked) and bounded by the dashboard window.
 * Backed by the same cached distinct-values scan as the trace-list filter dropdown.
 */
export function useWidgetFieldValues(
  projectId: string,
  view: "spans" | "traces" | undefined,
  field: string,
  range: TimeRange,
  enabled: boolean,
): { values: WidgetFieldValue[]; isLoading: boolean } {
  const { user, sessionReady } = useTraceApiUser();
  const floored = quantizeRange(range);

  const active = enabled && sessionReady && !!projectId && !!view && !!field;
  const { data, isLoading } = useQuery({
    queryKey: [
      "widget-field-values",
      projectId,
      view ?? null,
      field,
      floored.start.getTime(),
      floored.end.getTime(),
    ],
    queryFn: () => api.fetchWidgetFieldValues(projectId, view!, field, floored, user),
    enabled: active,
    staleTime: 30_000,
  });
  // Mask React Query's retained cache while inactive so a row that switched field
  // or to a non-enumerable op reports no values rather than a stale list.
  return active ? { values: data?.values ?? [], isLoading } : { values: [], isLoading: false };
}

// The preview pairs each result with the spec that produced it: keepPreviousData
// shows the previous rows while a new query is in flight, and rendering those
// rows with the NEW draft's display/unit/aggregation would briefly mislabel
// them (e.g. an old additive sum series drawn with avg's gap semantics).
// Rendering from data.spec keeps every frame internally consistent.
export interface WidgetPreviewData {
  spec: WidgetSpec;
  result: WidgetQueryResult;
}

export function useWidgetPreview(
  projectId: string,
  draft: unknown,
  range: TimeRange,
  bucketSeconds?: number,
  refetchOptions: WidgetDataRefetchOptions = {},
  timeBasis?: "span_start" | "span_end",
) {
  const { user, sessionReady } = useTraceApiUser();
  const floored = quantizeRange(range);

  return useQuery({
    queryKey: [
      "widget-preview",
      projectId,
      JSON.stringify(draft),
      floored.start.getTime(),
      floored.end.getTime(),
      bucketSeconds ?? null,
      timeBasis ?? "span_start",
    ],
    queryFn: async (): Promise<WidgetPreviewData> => {
      const spec = parseSpec(draft)!;
      return {
        spec,
        result: await api.runWidgetQuery(projectId, spec, floored, user, bucketSeconds, timeBasis),
      };
    },
    enabled: sessionReady && !!projectId && isSpecComplete(draft),
    staleTime: 10_000,
    retry: false,
    placeholderData: keepPreviousData,
    ...refetchOptions,
  });
}
