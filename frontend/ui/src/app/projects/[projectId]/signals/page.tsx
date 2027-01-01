"use client";

import { PageHeader } from "@/components/layout/page-header";
import { useLayout } from "@/components/layout/layout-context";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useSearchParams, useRouter } from "next/navigation";
import { PlanType } from "@traceroot/core";
import { DateFilterSelect } from "@/components/date-filter-select";
import { LoadingState } from "@/components/ui/loading-state";
import { SearchFilterBar } from "@/components/search-filter-bar";
import { PricingDialog } from "@/ee/features/billing/PricingDialog";
import { ListPagination } from "@/components/list-pagination";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { TraceSearchFilterInput } from "@/features/filters/trace-search-filter-input";
import type { FilterFieldDef } from "@/features/filters/registry";
import type { Predicate } from "@/types/api";
import { useAllDetectorNames } from "@/features/detectors/hooks/use-detectors";
import { useLoopList } from "@/features/loops/hooks/use-loops";
import { useListPageState } from "@/lib/hooks/use-list-page-state";
import { useScrollToTopOnChange } from "@/lib/hooks/use-scroll-to-top-on-change";
import { useRetention } from "@/lib/hooks/use-retention";
import { SIGNAL_ID_PARAM, SIGNAL_STATUSES } from "@traceroot/core/signals";
import { useSignalSetup, useSignals } from "@/ee/features/signals/hooks";
import { SignalsEmptyState } from "@/ee/features/signals/components/signals-empty-state";
import { Button } from "@/components/ui/button";
import { SignalDetailPanel } from "@/ee/features/signals/components/signal-detail-panel";
import { SignalSourceCell, hitNoun } from "@/ee/features/signals/components/signal-source";
import { STATUS_LABELS } from "@/ee/features/signals/components/signal-status-control";
import { serializeFiltersParam } from "@/features/filters/predicate";
import { buildUrlWithFilters, formatDate, cn } from "@/lib/utils";
import { LOOP_LIMITS } from "@traceroot/core/loops/pure";

/** The list opens on open signals; removing the chip sticks (see useUrlFilters). */
const SIGNALS_DEFAULT_FILTERS: Predicate[] = [{ field: "status", op: "in", value: ["open"] }];
/** The time window when none is picked or stored. It counts hits; it never hides a signal. */
const SIGNALS_DEFAULT_DATE_FILTER_ID = "7d";

/** The filter chips of this list; every value is typed or picked, none is looked up in traces. */
/** `loopNames` is null where loops are switched off, which leaves the Loop field out. */
function signalFilterFields(detectorNames: string[], loopNames: string[] | null): FilterFieldDef[] {
  const field = (def: Omit<FilterFieldDef, "level" | "enum_values"> & { enum_values?: string[] }) =>
    ({ level: "SIGNAL", enum_values: [], ...def }) as FilterFieldDef;
  return [
    field({
      field: "signal_id",
      label: "Signal ID",
      type: "text",
      operators: ["eq"],
      value_source: "free_text",
    }),
    field({
      field: "title",
      label: "Signal name",
      type: "text",
      operators: ["contains"],
      value_source: "free_text",
    }),
    field({
      field: "detector_id",
      label: "Detector ID",
      type: "text",
      operators: ["eq"],
      value_source: "free_text",
    }),
    field({
      field: "detector",
      label: "Detector name",
      type: "categorical",
      operators: ["in"],
      value_source: "static_enum",
      enum_values: detectorNames,
    }),
    // A Loop by name: its signals are its hidden detector's, which the list route resolves.
    ...(loopNames
      ? [
          field({
            field: "loop",
            label: "Loop name",
            type: "categorical",
            operators: ["in"],
            value_source: "static_enum",
            enum_values: loopNames,
          }),
        ]
      : []),
    field({
      field: "status",
      label: "Status",
      type: "categorical",
      operators: ["in"],
      value_source: "static_enum",
      enum_values: [...SIGNAL_STATUSES],
    }),
  ];
}

const TH =
  "whitespace-nowrap border-r border-border px-3 py-1.5 text-left text-[12px] font-medium text-muted-foreground";
const TD = "whitespace-nowrap border-r border-border px-3 py-1.5 text-[12px]";

export default function SignalsPage() {
  const params = useParams();
  const router = useRouter();
  const projectId = params.projectId as string;
  const searchParams = useSearchParams();
  const selectedSignalId = searchParams.get(SIGNAL_ID_PARAM);
  // The open signal lives in the URL too, so a link to it can be shared and
  // the back button returns to it from a trace.
  const setSelectedSignalId = (id: string | null) => {
    if (!id) setFullscreen(false);
    const url = new URL(window.location.href);
    if (id) url.searchParams.set(SIGNAL_ID_PARAM, id);
    else url.searchParams.delete(SIGNAL_ID_PARAM);
    window.history.replaceState(null, "", url);
  };

  const retention = useRetention(projectId);
  const {
    state,
    queryOptions,
    updateFilters,
    updateDateFilter,
    updateCustomRange,
    updateLimit,
    goToPage,
    clampToTotal,
  } = useListPageState({
    defaultFilters: SIGNALS_DEFAULT_FILTERS,
    defaultDateFilterId: SIGNALS_DEFAULT_DATE_FILTER_ID,
    retentionDays: retention.retentionDays,
  });
  // The window counts each signal's affected traces, in the list and the panel.
  const range = { startAfter: queryOptions.start_after, endBefore: queryOptions.end_before };
  const rangePicker = (
    <DateFilterSelect
      dateFilter={state.dateFilter}
      customStartDate={state.customStartDate}
      customEndDate={state.customEndDate}
      onDateFilterChange={updateDateFilter}
      onCustomRangeChange={updateCustomRange}
      retentionDays={retention.retentionDays}
      onUpgradeClick={retention.onUpgradeClick}
    />
  );
  // The Tracing list narrowed to one signal's traces, in the same time range.
  const tracesHref = (signalId: string, traceId?: string) =>
    buildUrlWithFilters(`/projects/${projectId}/traces`, {
      dateFilter: state.dateFilter,
      customStartDate: state.customStartDate,
      customEndDate: state.customEndDate,
      extraParams: {
        filters: serializeFiltersParam([{ field: "signal_id", op: "eq", value: signalId }])!,
        ...(traceId ? { traceId } : {}),
      },
    });
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    if (!selectedSignalId) setFullscreen(false);
  }, [selectedSignalId]);

  // Every detector's name, not just the first page, so a project with more
  // than one page of detectors can still filter signals by all of them.
  const { data: detectorNames } = useAllDetectorNames(projectId);
  const { loopsEnabled } = useLayout();
  const { data: loops } = useLoopList(
    projectId,
    { limit: LOOP_LIMITS.loopsPerProject },
    { enabled: loopsEnabled },
  );
  const fields = useMemo(() => {
    const sorted = (names: string[]) => [...new Set(names)].sort((a, b) => a.localeCompare(b));
    return signalFilterFields(
      sorted((detectorNames ?? []).map((d) => d.name)),
      loopsEnabled ? sorted((loops?.data ?? []).map((l) => l.name)) : null,
    );
  }, [detectorNames, loops, loopsEnabled]);

  const { data, isLoading, isFetching, isFetchedAfterMount, isPlaceholderData, error } = useSignals(
    projectId,
    {
      page: queryOptions.page,
      limit: queryOptions.limit,
      filters: queryOptions.filters,
      ...range,
    },
  );

  // Every new page of rows, or a new filter/time range, starts at the top of the list.
  const listRef = useRef<HTMLDivElement>(null);
  useScrollToTopOnChange(
    listRef,
    JSON.stringify([queryOptions.page, queryOptions.limit, queryOptions.filters, range]),
  );
  const signals = data?.data ?? [];
  const meta = data?.meta;

  // A bookmark or shared link (`?page_index=`) can point past the end of the list; move
  // to the last page with rows instead of showing an empty list. Runs only on a total this
  // query fetched successfully since mount: useSignals keeps the previous query's rows while
  // the next one loads, a revisited page shows its cached response (fresh for staleTime, so
  // never refetched), and a failed fetch leaves the old data in place.
  const total = meta?.total;
  const totalIsFresh = isFetchedAfterMount && !isFetching && !isPlaceholderData && !error;
  useEffect(() => {
    if (!totalIsFresh || total === undefined) return;
    clampToTotal(total);
  }, [clampToTotal, total, totalIsFresh]);
  const selectedIndex = signals.findIndex((s) => s.id === selectedSignalId);
  // Filtered to a Loop, the count column counts examples.
  const loopFiltered = state.filters.some((f) => f.field === "loop");
  // Nothing listed: ask whether the project has any signal at all, to tell
  // "set up a detector" from "nothing matches these filters".
  const listEmpty = !isLoading && !error && signals.length === 0;
  const setup = useSignalSetup(projectId, listEmpty);

  if (listEmpty && setup.data?.signalCount === 0) {
    return (
      <div className="relative flex h-full text-[13px]">
        <ProjectBreadcrumb projectId={projectId} />
        <div className="flex flex-1 flex-col overflow-hidden">
          <PageHeader title="Signals" />
          <div className="flex-1 overflow-auto">
            <SignalsEmptyState projectId={projectId} setup={setup.data} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex h-full text-[13px]">
      <ProjectBreadcrumb projectId={projectId} />

      <div className="flex flex-1 flex-col overflow-hidden">
        <PageHeader title="Signals" />

        <SearchFilterBar
          searchInput={
            <TraceSearchFilterInput
              projectId={projectId}
              filters={state.filters}
              onFiltersChange={updateFilters}
              fields={fields}
              placeholder="Filter signals…"
            />
          }
          beforeDateFilter={rangePicker}
        />

        <div ref={listRef} className="flex-1 overflow-auto bg-background">
          {isLoading ? (
            <div className="flex h-64 items-center justify-center">
              <LoadingState label="Loading signals..." />
            </div>
          ) : error ? (
            <div className="flex h-64 flex-col items-center justify-center gap-3">
              <p className="text-[13px] text-destructive">Error loading signals</p>
            </div>
          ) : signals.length === 0 ? (
            setup.isPending ? (
              <div className="flex h-64 items-center justify-center">
                <LoadingState label="Loading signals..." />
              </div>
            ) : setup.error ? (
              <div className="flex h-64 flex-col items-center justify-center gap-3">
                <p className="text-[13px] text-muted-foreground">Unable to load signal setup.</p>
                <Button variant="outline" size="sm" onClick={() => void setup.refetch()}>
                  Try again
                </Button>
              </div>
            ) : (
              <div className="flex h-64 flex-col items-center justify-center gap-3 text-muted-foreground">
                <p>No signals match your filters.</p>
                {state.filters.length > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-[12px]"
                    onClick={() => updateFilters([])}
                  >
                    Clear filters
                  </Button>
                )}
              </div>
            )
          ) : (
            <table className="data-table w-full min-w-[44rem]">
              <thead className="sticky top-0 bg-background">
                <tr className="border-b border-border">
                  <th className={cn(TH, "w-[150px]")}>Timestamp</th>
                  <th className={cn(TH, "hidden xl:table-cell")}>Signal ID</th>
                  <th className={TH}>Signal name</th>
                  <th className={cn(TH, "hidden xl:table-cell")}>Detector ID</th>
                  <th className={TH}>Detector name</th>
                  <th className={cn(TH, "w-[120px] text-right")}>
                    {loopFiltered ? "Example traces" : "Affected traces"}
                  </th>
                  <th className="w-[90px] whitespace-nowrap px-3 py-1.5 text-left text-[12px] font-medium text-muted-foreground">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                {signals.map((signal) => {
                  const noun = hitNoun(signal.source);
                  const count = signal.rangeHitCount ?? signal.hitCount;
                  // A Loop's detector is hidden and its ID opens nothing, and the Detector ID
                  // filter would not match a Loop's ID: the name cell links the Loop.
                  const detectorId = signal.source.kind === "detector" ? signal.detectorId : null;
                  return (
                    <tr
                      key={signal.id}
                      onClick={() => setSelectedSignalId(signal.id)}
                      className={cn(
                        "cursor-pointer border-b border-border transition-colors",
                        selectedSignalId === signal.id ? "bg-accent" : "hover:bg-muted",
                      )}
                    >
                      <td className={cn(TD, "whitespace-nowrap text-muted-foreground")}>
                        {formatDate(signal.createTime)}
                      </td>
                      <td
                        className={cn(
                          TD,
                          "hidden max-w-[11rem] truncate font-mono text-[12px] text-muted-foreground xl:table-cell",
                        )}
                        title={signal.id}
                      >
                        {signal.id}
                      </td>
                      {/* An auto-layout table ignores a cell's max-width, so a block inside caps it. */}
                      <td className={cn(TD, "text-foreground")} title={signal.title}>
                        <div className="max-w-[24rem] truncate">{signal.title}</div>
                      </td>
                      <td
                        className={cn(
                          TD,
                          "hidden max-w-[11rem] truncate font-mono text-[12px] text-muted-foreground xl:table-cell",
                        )}
                        title={detectorId ?? undefined}
                      >
                        {detectorId ? (
                          <Link
                            href={`/projects/${projectId}/detectors/${detectorId}`}
                            onClick={(e) => e.stopPropagation()}
                            className="hover:text-foreground hover:underline"
                            aria-label={`Open detector ${signal.detectorName ?? detectorId}`}
                          >
                            {detectorId}
                          </Link>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className={cn(TD, "text-foreground")}>
                        <SignalSourceCell
                          projectId={projectId}
                          source={signal.source}
                          detectorName={signal.detectorName}
                        />
                      </td>
                      <td className={cn(TD, "text-right tabular-nums text-muted-foreground")}>
                        <Link
                          href={tracesHref(signal.id)}
                          onClick={(e) => e.stopPropagation()}
                          className="hover:text-foreground hover:underline"
                          // A Loop's hits are the traces its runs cited, not all it affected.
                          title={
                            noun === "example"
                              ? `View example traces for ${signal.title}`
                              : undefined
                          }
                          aria-label={`View ${noun} traces for ${signal.title}`}
                        >
                          {count}
                        </Link>
                      </td>
                      <td className="px-3 py-1.5 text-[12px] text-foreground">
                        {STATUS_LABELS[signal.status]}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {meta && (
          <ListPagination
            page={state.page}
            limit={state.limit}
            total={meta.total}
            onPageChange={goToPage}
            onLimitChange={updateLimit}
          />
        )}
      </div>

      {/* Detail panel: overlays the right side, like the trace and session panels.
          Full screen it starts below the header bar and right of the sidebar, as the trace panel does. */}
      {selectedSignalId && (
        <div
          className={cn(
            "animate-slide-in-right fixed bottom-0 right-0 z-50 border-l border-border bg-background shadow-[0_4px_12px_rgba(11,16,21,0.08)] transition-[width,top] duration-200",
            fullscreen
              ? "top-[var(--app-header-h)] w-[calc(100%-var(--app-nav-w))]"
              : "top-0 w-[70%]",
          )}
        >
          <SignalDetailPanel
            projectId={projectId}
            signalId={selectedSignalId}
            onClose={() => setSelectedSignalId(null)}
            onNavigate={(direction) => {
              const next = direction === "up" ? selectedIndex - 1 : selectedIndex + 1;
              if (next >= 0 && next < signals.length) setSelectedSignalId(signals[next].id);
            }}
            canNavigateUp={selectedIndex > 0}
            canNavigateDown={selectedIndex >= 0 && selectedIndex < signals.length - 1}
            onOpenTrace={(traceId) => router.push(tracesHref(selectedSignalId, traceId))}
            range={range}
            rangePicker={rangePicker}
            tracesHref={tracesHref(selectedSignalId)}
            fullscreen={fullscreen}
            onToggleFullscreen={() => setFullscreen((v) => !v)}
          />
        </div>
      )}

      <PricingDialog
        open={retention.showPricing}
        onOpenChange={retention.closePricing}
        workspaceId={retention.workspaceId}
        currentPlan={(retention.billingPlan as PlanType) || PlanType.FREE}
        hasSubscription={retention.hasSubscription}
      />
    </div>
  );
}
