"use client";

import { useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useParams, useSearchParams, useRouter } from "next/navigation";
import { useLayout } from "@/components/layout/layout-context";
import type { TraceSource } from "@/lib/api/traces";
import { ApiError, PROJECT_NOT_FOUND } from "@/lib/api/errors";
import { X, Inbox, AlertTriangle, Plus } from "lucide-react";
import { DOMAIN_ICONS } from "@/components/icons/domain-icons";
import { Switch } from "@/components/ui/switch";
import { SearchFilterBar } from "@/components/search-filter-bar";
import { TraceSearchFilterInput } from "@/features/filters/trace-search-filter-input";
import { ListPagination } from "@/components/list-pagination";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { cn, buildUrlWithFilters } from "@/lib/utils";
import type { TraceListItem } from "@/types/api";
import { useTraces, usePrefetchTraces, useTracesExist } from "@/features/traces/hooks";
import { useRetention } from "@/lib/hooks/use-retention";
import { PricingDialog } from "@/ee/features/billing/PricingDialog";
import { PlanType } from "@traceroot/core";
import { useListPageState } from "@/lib/hooks/use-list-page-state";
import { useScrollToTopOnChange } from "@/lib/hooks/use-scroll-to-top-on-change";
import { useLocalStorage } from "@/lib/hooks/use-local-storage";
import { TraceViewerPanel, GettingStarted } from "@/features/traces/components";
import { LoadingState } from "@/components/ui/loading-state";
import type { TraceSelection } from "@/features/traces";
import { Button } from "@/components/ui/button";
import {
  SaveTestCaseDrawer,
  TraceEvaluationChip,
  SpanDatasetChip,
} from "@/features/evaluations/components/trace-integration";
import { useTraceTestCases } from "@/features/evaluations/hooks";
import { formatContentPreview } from "@/features/traces/utils";
import { TraceListTable } from "@/features/traces/components/TraceListTable";
import { ColumnPicker } from "@/features/traces/components/ColumnPicker";
// Imported from the hook's own module, not the feature barrel: the page tests replace that
// barrel wholesale with a factory mock, and a barrel import here would go missing under it.
import { useTraceColumns } from "@/features/traces/hooks/use-trace-columns";
import { useTraceSignalIds } from "@/ee/features/signals/hooks";
import { useSession as useAuthSession } from "@/lib/auth-client";
import type { TraceWait } from "@/lib/hooks/use-trace-wait";
import { TraceLabelChips, TraceLabelPicker } from "@/features/labels/TraceLabelControls";

// Tab definitions
const tabs = [
  { id: "traces", label: "Traces", icon: DOMAIN_ICONS.trace, href: "traces" },
  { id: "users", label: "Users", icon: DOMAIN_ICONS.user, href: "users" },
  { id: "sessions", label: "Sessions", icon: DOMAIN_ICONS.session, href: "sessions" },
];

/** How long "Your first trace arrived. Opening it…" shows before the trace opens. */
const FIRST_TRACE_OPEN_DELAY_MS = 1500;

/**
 * The trace API refused the project: the person has no access to it (403), or the
 * project doesn't exist (404 with the access check's PROJECT_NOT_FOUND; any other
 * 404 stays a generic error). Unlike a server error, this doesn't clear on its own,
 * so the page stops polling.
 */
function isProjectRefused(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    (error.status === 403 || (error.status === 404 && error.detail === PROJECT_NOT_FOUND))
  );
}

/** Whether a polled query's last fetch was refused (see isProjectRefused). */
function queryRefused(query: unknown): boolean {
  return isProjectRefused((query as { state?: { error?: unknown } } | undefined)?.state?.error);
}

export default function TracesPage() {
  const params = useParams();
  const searchParams = useSearchParams();
  const router = useRouter();
  const projectId = params.projectId as string;
  const queryClient = useQueryClient();
  const { setHideAiButton } = useLayout();
  const { isPending: authPending } = useAuthSession();
  const userId = searchParams.get("user_id");
  const traceIdFromUrl = searchParams.get("traceId");
  // Set alongside traceId when the popped-out trace is an RCA agent trace (the
  // viewer was showing the analysis when "open in new tab" was clicked). Only
  // the deep-linked id is ever opened under that scope — see the panel's
  // `source` below.
  const sourceFromUrl = searchParams.get("source");
  // Set when a trace is opened in a new tab via the panel's "open in new tab"
  // button, so the panel mounts already expanded to full width. Held as state
  // (not a derived value) so it only seeds the first trace opened from the URL:
  // once the user closes the panel, opening another trace defaults back to the
  // unexpanded width rather than re-expanding from the lingering URL param.
  const [startFullscreen, setStartFullscreen] = useState(searchParams.get("fullscreen") === "1");

  const retention = useRetention(projectId);

  // Use URL-synced state management hook (shares date filter with other pages)
  const {
    state,
    updateDateFilter,
    updateCustomRange,
    updateFilters,
    updateLimit,
    goToPage,
    queryOptions,
  } = useListPageState({ retentionDays: retention.retentionDays });

  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(traceIdFromUrl);
  // Scope of the open trace. The list is customer-only, so selecting a row
  // always means "user"; the one way to open an internal trace here is the
  // ?traceId=&source=agent deep link (an RCA agent trace popped out of a
  // viewer).
  const [selectedSource, setSelectedSource] = useState<TraceSource>(
    traceIdFromUrl && sourceFromUrl === "agent" ? "agent" : "user",
  );
  const selectTrace = (traceId: string | null, source: TraceSource = "user") => {
    setSelectedTraceId(traceId);
    setSelectedSource(source);
  };
  // Warm the span→dataset chip data as soon as a trace is selected, so the
  // "Dataset:" chip is ready before the user opens a span (no per-span latency).
  useTraceTestCases(projectId, selectedTraceId ?? "");
  // Save-as-test-case (offline eval): which span the drawer targets (undefined = root).
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveSpanId, setSaveSpanId] = useState<string | undefined>(undefined);
  // Close the drawer (and drop its target span) whenever the selected trace changes —
  // including closing the viewer entirely. Without this, the drawer reopens on the
  // NEXT trace still targeting a span from the previous one (which won't resolve
  // there), stuck with no way out but closing and reopening it.
  useEffect(() => {
    setSaveOpen(false);
    setSaveSpanId(undefined);
  }, [selectedTraceId]);
  // Persisted per-project so a live view survives reloads, navigation, and re-login.
  // Default false: a project the user never toggled behaves exactly as before.
  const [autoRefresh, setAutoRefresh] = useLocalStorage(
    `traceroot:traces:live:v1:${projectId}`,
    false,
  );
  // Fetch traces with combined query options + user filter from URL.
  // Evaluation traces are excluded from this default list.
  const { data, isLoading, isFetching, dataUpdatedAt, error } = useTraces(
    projectId,
    {
      ...queryOptions,
      user_id: userId || undefined,
    },
    // Live refresh stops for a refused project, like the probe below.
    { refetchInterval: (query: unknown) => (autoRefresh && !queryRefused(query) ? 5000 : false) },
  );
  const invalidFilter = error instanceof ApiError && error.status === 422;
  const traceListErrorMessage = invalidFilter
    ? typeof error.detail === "string"
      ? error.detail
      : "Try adjusting your filters or date range."
    : isProjectRefused(error)
      ? error.status === 403
        ? "You don't have access to this project."
        : "This project doesn't exist or has been deleted."
      : "Make sure the API server is running and you have API keys configured.";

  // Every new page of rows, or a new filter/search/time range, starts at the top of
  // the list. A live-refresh refetch keeps the same query, so it leaves the scroll alone.
  const listRef = useRef<HTMLDivElement>(null);
  useScrollToTopOnChange(listRef, JSON.stringify([queryOptions, userId]));

  const prefetchTraces = usePrefetchTraces(projectId);

  const { visibleColumns, toggleField, reset: resetColumns } = useTraceColumns(projectId);

  // Check if project has EVER sent traces — controls onboarding visibility.
  // Uses a dedicated endpoint that bypasses retention gating (returns a
  // boolean, not trace data) so projects with only retention-expired data
  // don't incorrectly show the onboarding screen.
  // staleTime: Infinity because once a project has traces it always will.
  // refetchInterval polls every 3s while onboarding is shown so the page
  // auto-transitions when the first trace arrives. It stops when the project is
  // refused: each poll of a probe that has no data yet puts it back to pending,
  // which would swap the error for "Loading traces..." every few seconds.
  const {
    data: existsData,
    isPending: hasEverTracedPending,
    error: existsError,
  } = useTracesExist(projectId, {
    refetchInterval: (query: unknown) => {
      const exists =
        (query as { state?: { data?: { exists?: boolean } } })?.state?.data?.exists ?? false;
      if (exists || queryRefused(query)) return false;
      return 3000;
    },
  });
  const hasEverTraced = existsData?.exists ?? false;
  // Auth-gated React Query reports isLoading: false while disabled (TanStack v5),
  // so derive a single "still figuring it out" flag from auth + the probe's isPending.
  const checking = authPending || hasEverTracedPending;
  useEffect(() => {
    if (hasEverTraced) queryClient.invalidateQueries({ queryKey: ["traces", projectId] });
  }, [hasEverTraced, projectId, queryClient]);

  const traces = data?.data || [];
  const total = data?.meta?.total ?? 0;
  // Read only while the Signal IDs column is shown.
  const traceIds = useMemo(() => (data?.data ?? []).map((t) => t.trace_id), [data]);
  const { data: signalIds, isError: signalIdsFailed } = useTraceSignalIds(
    projectId,
    traceIds,
    visibleColumns.includes("signal_ids"),
  );
  const noTracesYet = !checking && !hasEverTraced && !existsError;

  // The first trace's arrival, when this visit has been showing the setup tabs:
  // the tabs' line says it arrived, and a moment later the trace opens. Only a
  // trace that arrives while the page watches; a project that already had
  // traces opens on its list as before.
  // Held per project, so a watch never carries over to another project's page.
  // `hidden`: it arrived, but the list's filters or time range leave it out, so
  // the page leaves setup for the list as filtered, and says why it is empty.
  const [firstTraceState, setFirstTrace] = useState<
    { projectId: string } & (
      | { kind: "idle" | "opened" | "hidden" }
      | { kind: "watching"; existsSince?: number }
      | { kind: "arrived"; traceId: string }
    )
  >({ projectId, kind: "idle" });
  const firstTrace =
    firstTraceState.projectId === projectId
      ? firstTraceState
      : { projectId, kind: "idle" as const };
  useEffect(() => {
    if (noTracesYet && firstTrace.kind === "idle") setFirstTrace({ projectId, kind: "watching" });
  }, [noTracesYet, firstTrace.kind, projectId]);
  const newestTraceId = traces[0]?.trace_id;
  const existsSince = firstTrace.kind === "watching" ? firstTrace.existsSince : undefined;
  useEffect(() => {
    if (firstTrace.kind !== "watching" || !hasEverTraced) return;
    if (newestTraceId) {
      setFirstTrace({ projectId, kind: "arrived", traceId: newestTraceId });
    } else if (existsSince === undefined) {
      // The project has a trace; the list is refetched for it (see above).
      setFirstTrace({ projectId, kind: "watching", existsSince: Date.now() });
    } else if (!isFetching && dataUpdatedAt >= existsSince) {
      // Refetched since, and still empty: the filters leave the trace out.
      // They are the person's, so they stay as they are.
      setFirstTrace({ projectId, kind: "hidden" });
    }
  }, [
    firstTrace.kind,
    existsSince,
    hasEverTraced,
    newestTraceId,
    isFetching,
    dataUpdatedAt,
    projectId,
  ]);
  const arrivedTraceId = firstTrace.kind === "arrived" ? firstTrace.traceId : null;
  useEffect(() => {
    if (!arrivedTraceId) return;
    const open = setTimeout(() => {
      selectTrace(arrivedTraceId);
      setFirstTrace({ projectId, kind: "opened" });
    }, FIRST_TRACE_OPEN_DELAY_MS);
    return () => clearTimeout(open);
  }, [arrivedTraceId, projectId]);
  const showGettingStarted =
    noTracesYet ||
    firstTrace.kind === "arrived" ||
    (firstTrace.kind === "watching" && hasEverTraced && !newestTraceId);
  const firstTraceWait: TraceWait =
    firstTrace.kind === "arrived"
      ? { kind: "found", found: { projectId, traceId: firstTrace.traceId } }
      : { kind: "waiting" };

  // Hide AI button during loading AND when GettingStarted is shown
  const shouldHideAiButton = checking || showGettingStarted;

  useLayoutEffect(() => {
    setHideAiButton(shouldHideAiButton);
  }, [shouldHideAiButton, setHideAiButton]);

  const buildUrl = (path: string, extraParams?: Record<string, string>) =>
    buildUrlWithFilters(path, {
      dateFilter: state.dateFilter,
      customStartDate: state.customStartDate,
      customEndDate: state.customEndDate,
      extraParams,
    });

  return (
    <div className="relative flex h-full text-[13px]">
      <ProjectBreadcrumb projectId={projectId} />

      {/* Main content */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Tab navigation — hidden during onboarding or while checking */}
        {!checking && !showGettingStarted && (
          <div className="flex h-11 items-center border-b border-border bg-background">
            <div className="flex items-center gap-1 px-4">
              {tabs.map((tab) => {
                const Icon = tab.icon;
                const isActive = tab.id === "traces";
                return (
                  <Link
                    key={tab.id}
                    href={buildUrl(`/projects/${projectId}/${tab.href}`)}
                    className={cn(
                      "flex items-center gap-1.5 rounded-[2px] px-2.5 py-1.5 text-[13px] font-medium transition-colors",
                      isActive
                        ? "bg-accent text-accent-foreground"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {tab.label}
                  </Link>
                );
              })}
            </div>
          </div>
        )}

        {/* Filters bar — hidden during onboarding or while checking */}
        {!checking && !showGettingStarted && (
          <SearchFilterBar
            searchInput={
              <TraceSearchFilterInput
                projectId={projectId}
                filters={state.filters}
                onFiltersChange={updateFilters}
                startAfter={queryOptions.start_after}
                endBefore={queryOptions.end_before}
              />
            }
            dateFilter={state.dateFilter}
            customStartDate={state.customStartDate}
            customEndDate={state.customEndDate}
            onDateFilterChange={updateDateFilter}
            onCustomRangeChange={updateCustomRange}
            retentionDays={retention.retentionDays}
            onUpgradeClick={retention.onUpgradeClick}
            beforeDateFilter={
              <>
                <div
                  className="flex h-8 items-center gap-2 bg-background px-3 text-[13px] font-medium text-foreground transition-colors hover:bg-muted"
                  title={
                    autoRefresh
                      ? "Live list refresh on (every 5s) — click to disable"
                      : "Enable live list refresh"
                  }
                >
                  <label htmlFor="traces-live-refresh" className="cursor-pointer">
                    Live
                  </label>
                  <Switch
                    id="traces-live-refresh"
                    checked={autoRefresh}
                    onCheckedChange={setAutoRefresh}
                  />
                </div>
                <ColumnPicker
                  visibleColumns={visibleColumns}
                  onToggleField={toggleField}
                  onReset={resetColumns}
                />
              </>
            }
          >
            {userId && (
              <div className="flex items-center gap-1.5 rounded-[2px] border border-border bg-background py-1 pl-2.5 pr-1.5 hover:bg-muted">
                <DOMAIN_ICONS.user className="h-3 w-3 text-muted-foreground" />
                <span className="text-[12px] text-muted-foreground">User:</span>
                <span className="text-[12px] font-medium text-foreground">{userId}</span>
                <button
                  type="button"
                  onClick={() => router.push(buildUrl(`/projects/${projectId}/traces`))}
                  className="ml-1 rounded p-0.5 transition-colors hover:bg-muted"
                >
                  <X className="h-3 w-3 text-muted-foreground" />
                </button>
              </div>
            )}
          </SearchFilterBar>
        )}

        {/* Content */}
        <div className="flex-1 overflow-auto bg-background">
          {isLoading || checking ? (
            <div className="flex h-64 items-center justify-center">
              <LoadingState label="Loading traces..." />
            </div>
          ) : error && (!data || invalidFilter) ? (
            <div className="flex h-64 flex-col items-center justify-center gap-3 text-center">
              <AlertTriangle className="h-8 w-8 text-destructive/50" />
              <p className="text-[13px] text-destructive">Error loading traces</p>
              <p className="text-[12px] text-muted-foreground">{traceListErrorMessage}</p>
            </div>
          ) : showGettingStarted ? (
            <GettingStarted projectId={projectId} wait={firstTraceWait} />
          ) : traces.length === 0 ? (
            <div className="flex h-64 flex-col items-center justify-center gap-3 text-center">
              <Inbox className="h-8 w-8 text-muted-foreground/40" />
              <p className="text-[13px] text-muted-foreground">
                {firstTrace.kind === "hidden"
                  ? "Your first trace arrived, but the current filters hide it"
                  : "No traces found"}
              </p>
              <p className="text-[12px] text-muted-foreground">
                Try adjusting your filters or date range.
              </p>
            </div>
          ) : (
            <div className="flex h-full flex-col">
              <div ref={listRef} className="flex-1 overflow-auto">
                <TraceListTable
                  projectId={projectId}
                  traces={traces}
                  selectedTraceId={selectedTraceId}
                  onSelectTrace={selectTrace}
                  visibleColumns={visibleColumns}
                  signalIdsByTrace={signalIds?.signalIds}
                  signalIdsFailed={signalIdsFailed}
                />
              </div>

              <ListPagination
                page={state.page}
                limit={state.limit}
                total={total}
                onPageChange={goToPage}
                onLimitChange={updateLimit}
                onPrefetchPage={
                  autoRefresh
                    ? undefined
                    : (p) =>
                        prefetchTraces({ ...queryOptions, user_id: userId || undefined, page: p })
                }
              />
            </div>
          )}
        </div>
      </div>

      {/* Detail panel — TraceViewerPanel renders its own fixed slide-in overlay */}
      {selectedTraceId && (
        <TraceViewerPanel
          projectId={projectId}
          traceId={selectedTraceId}
          onClose={() => {
            selectTrace(null);
            setStartFullscreen(false);
          }}
          onNavigate={(direction) => {
            const currentIndex = traces.findIndex(
              (t: TraceListItem) => t.trace_id === selectedTraceId,
            );
            if (direction === "up" && currentIndex > 0) {
              selectTrace(traces[currentIndex - 1].trace_id);
            } else if (direction === "down" && currentIndex < traces.length - 1) {
              selectTrace(traces[currentIndex + 1].trace_id);
            }
          }}
          canNavigateUp={traces.findIndex((t: TraceListItem) => t.trace_id === selectedTraceId) > 0}
          canNavigateDown={
            traces.findIndex((t: TraceListItem) => t.trace_id === selectedTraceId) <
            traces.length - 1
          }
          dateFilter={state.dateFilter}
          customStartDate={state.customStartDate}
          customEndDate={state.customEndDate}
          initialFullscreen={startFullscreen}
          spanLabels={(selection) =>
            selectedSource === "user" && (selection.type === "trace" || !selection.span.pending) ? (
              <TraceLabelChips
                projectId={projectId}
                traceId={selectedTraceId}
                spanId={selection.type === "span" ? selection.span.span_id : null}
              />
            ) : null
          }
          // Offline eval: save any span (or the trace root) as a dataset test case.
          spanHeaderAction={(selection: TraceSelection) => (
            <div className="flex flex-wrap justify-end gap-1.5">
              {selectedSource === "user" &&
                (selection.type === "trace" || !selection.span.pending) && (
                  <TraceLabelPicker
                    key={`${selectedTraceId}:${selection.type === "span" ? selection.span.span_id : ""}`}
                    projectId={projectId}
                    traceId={selectedTraceId}
                    spanId={selection.type === "span" ? selection.span.span_id : null}
                  />
                )}
              <Button
                variant="outline"
                size="sm"
                className="h-7 shrink-0 gap-1.5 text-[12px]"
                onClick={() => {
                  setSaveSpanId(selection.type === "span" ? selection.span.span_id : undefined);
                  setSaveOpen(true);
                }}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden />
                Add to datasets
              </Button>
            </div>
          )}
          // Offline eval: while the "Save as test case" drawer is open, clicking a
          // different span in the tree retargets the drawer to that span.
          onSelectionChange={(selection: TraceSelection) => {
            if (saveOpen) {
              setSaveSpanId(selection.type === "span" ? selection.span.span_id : undefined);
            }
          }}
          // Offline eval: a trace-level chip when this trace came from a run, and
          // a per-span "Dataset:" chip marking a span already saved as a test case.
          spanExtraTags={(selection: TraceSelection) =>
            selection.type === "trace" ? (
              <TraceEvaluationChip projectId={projectId} traceId={selectedTraceId} />
            ) : (
              <SpanDatasetChip
                projectId={projectId}
                traceId={selectedTraceId}
                spanId={selection.span.span_id}
              />
            )
          }
          // Customer surface, so state the scope explicitly rather than inheriting it:
          // the reader already defaults to customer traffic, so this is defense in depth,
          // and it also pins the trace-detail cache key this panel shares with the live
          // SSE writer. Self-traces are reached from the detector runs surface, which
          // asks for source="detector" explicitly; here an internal trace is open only
          // via the ?source=agent deep link (selectedSource), and navigating to a
          // list row drops back to "user".
          source={selectedSource}
        />
      )}

      <SaveTestCaseDrawer
        projectId={projectId}
        traceId={selectedTraceId}
        spanId={saveSpanId}
        open={saveOpen}
        onOpenChange={setSaveOpen}
      />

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
