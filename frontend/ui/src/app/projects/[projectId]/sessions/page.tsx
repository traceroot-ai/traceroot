"use client";

import { useMemo, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useLayout } from "@/components/layout/layout-context";
import { DOMAIN_ICONS } from "@/components/icons/domain-icons";
import { LoadingState } from "@/components/ui/loading-state";
import { SearchFilterBar } from "@/components/search-filter-bar";
import { ListPagination } from "@/components/list-pagination";
import { SortableHeader } from "@/components/sortable-header";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { SessionDetailPanel } from "@/features/traces/components/SessionDetailPanel";
import { useSessions } from "@/features/traces/hooks";
import { useRetention } from "@/lib/hooks/use-retention";
import { PricingDialog } from "@/ee/features/billing/PricingDialog";
import { PlanType } from "@traceroot/core";
import { useListPageState } from "@/lib/hooks/use-list-page-state";
import { useScrollToTopOnChange } from "@/lib/hooks/use-scroll-to-top-on-change";
import { useSession as useAuthSession } from "@/lib/auth-client";
import {
  formatDate,
  formatCost,
  formatTokenFlow,
  formatExactTokens,
  cn,
  buildUrlWithFilters,
} from "@/lib/utils";
import type { SessionListItem, SessionQueryOptions, SessionSortKey } from "@/types/api";

const tabs = [
  { id: "traces", label: "Traces", icon: DOMAIN_ICONS.trace, href: "traces" },
  { id: "users", label: "Users", icon: DOMAIN_ICONS.user, href: "users" },
  { id: "sessions", label: "Sessions", icon: DOMAIN_ICONS.session, href: "sessions" },
];

// No default: sessions arrive by latest activity, which no column shows.
const SORT_KEYS: readonly SessionSortKey[] = ["timestamp", "traces"];

function getTotalCost(session: SessionListItem): number | null {
  return session.total_cost ?? null;
}

export default function SessionsPage() {
  const params = useParams();
  const searchParams = useSearchParams();
  const projectId = params.projectId as string;
  const { setHideAiButton } = useLayout();
  const { isPending: authPending } = useAuthSession();
  const sessionIdFromUrl = searchParams.get("sessionId");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(sessionIdFromUrl);

  const retention = useRetention(projectId);

  const {
    state,
    updateDateFilter,
    updateCustomRange,
    updateKeyword,
    updateLimit,
    goToPage,
    queryOptions,
    sort,
    toggleSort,
  } = useListPageState({ retentionDays: retention.retentionDays, sortKeys: SORT_KEYS });
  const sortDirection = (key: SessionSortKey) => (sort?.key === key ? sort.order : undefined);

  const sessionQueryOptions = useMemo<SessionQueryOptions>(
    () => ({
      page: queryOptions.page,
      limit: queryOptions.limit,
      search_query: queryOptions.search_query,
      start_after: queryOptions.start_after,
      end_before: queryOptions.end_before,
      sort: queryOptions.sort,
      order: queryOptions.order,
    }),
    [queryOptions],
  );

  // Every new page of rows, or a new search/time range, starts at the top of the list.
  const listRef = useRef<HTMLDivElement>(null);
  useScrollToTopOnChange(listRef, JSON.stringify(sessionQueryOptions));

  useLayoutEffect(() => {
    setHideAiButton(false);
  }, [setHideAiButton]);

  const { data, isPending: dataPending, error } = useSessions(projectId, sessionQueryOptions);
  // Auth-gated React Query reports isLoading: false while disabled (TanStack v5).
  // Use isPending OR'd with auth pending so the loading branch shows during the
  // auth-resolution window instead of falling through to the empty state.
  const checking = authPending || dataPending;

  const sessions = data?.data || [];
  const total = data?.meta?.total ?? 0;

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

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Tab navigation */}
        <div className="flex h-11 items-center border-b border-border bg-background">
          <div className="flex gap-1 px-4">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = tab.id === "sessions";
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

        {/* Filters bar */}
        <SearchFilterBar
          searchValue={state.keyword}
          onSearchChange={updateKeyword}
          searchPlaceholder="Search..."
          dateFilter={state.dateFilter}
          customStartDate={state.customStartDate}
          customEndDate={state.customEndDate}
          onDateFilterChange={updateDateFilter}
          onCustomRangeChange={updateCustomRange}
          retentionDays={retention.retentionDays}
          onUpgradeClick={retention.onUpgradeClick}
        />

        {/* Content */}
        <div className="flex-1 overflow-auto bg-background">
          {checking ? (
            <div className="flex h-64 items-center justify-center">
              <LoadingState label="Loading sessions..." />
            </div>
          ) : error && !data ? (
            <div className="flex h-64 flex-col items-center justify-center gap-3">
              <p className="text-[13px] text-destructive">Error loading sessions</p>
              <p className="text-[12px] text-muted-foreground">
                Make sure the API server is running.
              </p>
            </div>
          ) : sessions.length === 0 ? (
            <div className="flex h-64 flex-col items-center justify-center gap-3">
              <DOMAIN_ICONS.session className="h-10 w-10 text-muted-foreground" />
              <p className="text-[13px] text-muted-foreground">No sessions found</p>
              <p className="text-[12px] text-muted-foreground">
                Sessions will appear here when traces include session_id.
              </p>
            </div>
          ) : (
            <div className="flex h-full flex-col">
              <div ref={listRef} className="flex-1 overflow-auto">
                <table className="data-table w-full tabular-nums [&_:is(th,td):nth-child(n+4)]:text-right">
                  <thead className="sticky top-0 bg-background">
                    <tr className="border-b border-border">
                      <SortableHeader
                        className="w-[140px] whitespace-nowrap border-r border-border px-3 py-1.5 text-left text-[12px] font-medium text-muted-foreground"
                        label="Timestamp"
                        direction={sortDirection("timestamp")}
                        onSort={() => toggleSort("timestamp")}
                      />
                      <th className="whitespace-nowrap border-r border-border px-3 py-1.5 text-left text-[12px] font-medium text-muted-foreground">
                        Session ID
                      </th>
                      <th className="w-[140px] whitespace-nowrap border-r border-border px-3 py-1.5 text-left text-[12px] font-medium text-muted-foreground">
                        User ID
                      </th>
                      <th className="w-[110px] whitespace-nowrap border-r border-border px-3 py-1.5 text-left text-[12px] font-medium text-muted-foreground">
                        Tokens
                      </th>
                      <th className="w-[100px] whitespace-nowrap border-r border-border px-3 py-1.5 text-left text-[12px] font-medium text-muted-foreground">
                        Cost
                      </th>
                      <SortableHeader
                        className="w-[70px] whitespace-nowrap px-3 py-1.5 text-left text-[12px] font-medium text-muted-foreground"
                        label="Traces"
                        direction={sortDirection("traces")}
                        onSort={() => toggleSort("traces")}
                      />
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((session: SessionListItem) => (
                      <tr
                        key={session.session_id}
                        onClick={() => {
                          setSelectedSessionId(session.session_id);
                        }}
                        className={cn(
                          "cursor-pointer border-b border-border transition-colors",
                          selectedSessionId === session.session_id ? "bg-accent" : "hover:bg-muted",
                        )}
                      >
                        <td className="whitespace-nowrap border-r border-border px-3 py-1.5 text-[12px] text-muted-foreground">
                          {formatDate(session.first_trace_time)}
                        </td>
                        <td className="whitespace-nowrap border-r border-border px-3 py-1.5 text-[12px] text-foreground">
                          {session.session_id}
                        </td>
                        <td className="whitespace-nowrap border-r border-border px-3 py-1.5 text-[12px] text-muted-foreground">
                          {session.user_ids.length > 0 ? (
                            <span
                              className="flex items-center gap-1.5"
                              title={session.user_ids.join("\n")}
                            >
                              <span className="block min-w-0 truncate">{session.user_ids[0]}</span>
                              {session.user_ids.length > 1 && (
                                <span className="shrink-0">+{session.user_ids.length - 1}</span>
                              )}
                            </span>
                          ) : (
                            "-"
                          )}
                        </td>
                        <td className="whitespace-nowrap border-r border-border px-3 py-1.5 text-[12px] text-muted-foreground">
                          {(session.total_input_tokens ?? 0) + (session.total_output_tokens ?? 0) >
                          0 ? (
                            <span
                              title={`${formatExactTokens(session.total_input_tokens)} / ${formatExactTokens(session.total_output_tokens)}`}
                            >
                              {formatTokenFlow(
                                session.total_input_tokens,
                                session.total_output_tokens,
                              )}
                            </span>
                          ) : (
                            "-"
                          )}
                        </td>
                        <td className="whitespace-nowrap border-r border-border px-3 py-1.5 text-[12px] text-muted-foreground">
                          {formatCost(getTotalCost(session))}
                        </td>
                        <td className="whitespace-nowrap px-3 py-1.5 text-[12px] text-muted-foreground">
                          {session.trace_count}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <ListPagination
                page={state.page}
                limit={state.limit}
                total={total}
                onPageChange={goToPage}
                onLimitChange={updateLimit}
              />
            </div>
          )}
        </div>
      </div>

      {/* Detail panel - overlays right side, slides in from right (like traces) */}
      {selectedSessionId && (
        <div className="animate-slide-in-right fixed bottom-0 right-0 top-0 z-50 w-[70%] border-l border-border bg-background shadow-[0_4px_12px_rgba(11,16,21,0.08)]">
          <SessionDetailPanel
            projectId={projectId}
            sessionId={selectedSessionId}
            onClose={() => setSelectedSessionId(null)}
            onNavigate={(direction) => {
              const currentIndex = sessions.findIndex(
                (s: SessionListItem) => s.session_id === selectedSessionId,
              );
              if (direction === "up" && currentIndex > 0) {
                setSelectedSessionId(sessions[currentIndex - 1].session_id);
              } else if (direction === "down" && currentIndex < sessions.length - 1) {
                setSelectedSessionId(sessions[currentIndex + 1].session_id);
              }
            }}
            canNavigateUp={
              sessions.findIndex((s: SessionListItem) => s.session_id === selectedSessionId) > 0
            }
            canNavigateDown={
              sessions.findIndex((s: SessionListItem) => s.session_id === selectedSessionId) <
              sessions.length - 1
            }
            dateFilter={state.dateFilter}
            customStartDate={state.customStartDate}
            customEndDate={state.customEndDate}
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
