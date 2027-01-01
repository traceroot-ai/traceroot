"use client";

import { PageHeader } from "@/components/layout/page-header";
import { useEffect, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { hasOutstandingAlertPage } from "@traceroot/core";
import { Button } from "@/components/ui/button";
import { LoadingState } from "@/components/ui/loading-state";
import { ListPagination } from "@/components/list-pagination";
import { SearchFilterBar } from "@/components/search-filter-bar";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { useAlertChannelOptions } from "@/features/alerts/hooks/use-alert-channel-options";
import { AlertsOnboarding } from "@/features/alerts/components/alerts-onboarding";
import { AlertChannelLoadState } from "@/features/alerts/components/alert-channels";
import { AlertsCapacityNotice } from "@/features/alerts/components/alerts-capacity-notice";
import { AlertsTable } from "@/features/alerts/components/alerts-table";
import { DeleteAlertDialog } from "@/features/alerts/components/delete-alert-dialog";
import { isAlertCapacityLow, isAtAlertCapacity } from "@/features/alerts/capacity";
import {
  useAlertCapacity,
  useAlertList,
  useDeleteAlert,
  useSetAlertStatus,
  type AlertSummary,
} from "@/features/alerts/hooks/use-alerts";
import { useListPageState } from "@/lib/hooks/use-list-page-state";
import { useRememberListQuery } from "@/lib/hooks/use-list-return";
import { useScrollToTopOnChange } from "@/lib/hooks/use-scroll-to-top-on-change";

export default function AlertsPage() {
  const params = useParams();
  const router = useRouter();
  const projectId = params.projectId as string;

  const [deleteTarget, setDeleteTarget] = useState<{
    id: string;
    name: string;
    hasOpenPage: boolean;
  } | null>(null);

  const { state, queryOptions, updateKeyword, updateLimit, goToPage, clampToTotal } =
    useListPageState();
  // The page lives in the URL; recorded so an alert's Back, Cancel and Save
  // return to this page instead of the first one.
  const searchParams = useSearchParams();
  useRememberListQuery(`alerts:${projectId}`, searchParams.toString());

  const { data, isLoading, isFetching, isPlaceholderData, error } = useAlertList(projectId, {
    page: queryOptions.page,
    limit: queryOptions.limit,
    search_query: queryOptions.search_query,
  });

  // Every new page of rows, or a new search, starts at the top of the list.
  const listRef = useRef<HTMLDivElement>(null);
  useScrollToTopOnChange(
    listRef,
    JSON.stringify([queryOptions.page, queryOptions.limit, queryOptions.search_query]),
  );

  const { data: capacity } = useAlertCapacity(projectId);
  const {
    data: options,
    isError: optionsFailed,
    refetch: retryOptions,
  } = useAlertChannelOptions(projectId);
  const canEdit = !!options && !("readOnly" in options);

  const deleteMutation = useDeleteAlert(projectId);
  const statusMutation = useSetAlertStatus(projectId);

  const alerts = data?.data ?? [];
  const meta = data?.meta;

  // A delete (or a deep link) can leave the page past the end of the list; pull it back
  // to the last page with rows. Skipped while the previous query's rows are shown as
  // placeholder: their total belongs to a different query and would clamp a valid page.
  // Skipped while a fetch is in flight too: this page's own cached total can predate an
  // alert added since, until the refetch lands.
  useEffect(() => {
    if (isFetching || isPlaceholderData) return;
    clampToTotal(meta?.total ?? 0);
  }, [clampToTotal, meta?.total, isFetching, isPlaceholderData]);

  const isEmptyProject = !isLoading && !error && (meta?.total ?? 0) === 0 && !state.keyword;
  const isEmptySearch = !isLoading && !error && alerts.length === 0 && !!state.keyword;
  // The onboarding splash is the whole page for a project with no alerts, so
  // the search bar and the header action stay out of its way.
  const showListChrome = !isLoading && !error && !isEmptyProject;

  // Off anything that is not running, on anything that is: a parked rule's
  // action is to start it, not to pause a rule already stopped.
  const handleToggleStatus = (alert: AlertSummary) => {
    statusMutation.mutate({
      alertId: alert.id,
      status: alert.status === "ACTIVE" ? "PAUSED" : "ACTIVE",
    });
  };

  const handleDeleteConfirm = () => {
    if (!deleteTarget) return;
    deleteMutation.mutate(deleteTarget.id, { onSuccess: () => setDeleteTarget(null) });
  };

  return (
    <div className="relative flex h-full text-[13px]">
      <ProjectBreadcrumb projectId={projectId} />

      <div className="flex flex-1 flex-col overflow-hidden">
        <PageHeader
          title="Alerts"
          actions={
            showListChrome && canEdit ? (
              <>
                {capacity && isAlertCapacityLow(capacity) && (
                  <span className="text-[12px] text-muted-foreground">
                    {capacity.used} of {capacity.max} alerts used
                  </span>
                )}
                <Button
                  size="sm"
                  disabled={isAtAlertCapacity(capacity)}
                  onClick={() => router.push(`/projects/${projectId}/alerts/new`)}
                >
                  New alert
                </Button>
              </>
            ) : undefined
          }
        />

        {/* No date filter: an alert is configuration, and the list endpoint
            takes no time range. */}
        {showListChrome && (
          <SearchFilterBar searchValue={state.keyword} onSearchChange={updateKeyword} />
        )}
        {showListChrome && !options && optionsFailed && (
          <AlertChannelLoadState retry={() => void retryOptions()} />
        )}

        {showListChrome && canEdit && (
          <AlertsCapacityNotice
            capacity={capacity}
            className="border-b border-border px-4 py-2 text-muted-foreground"
          />
        )}

        <div ref={listRef} className="flex-1 overflow-auto bg-background">
          {isLoading ? (
            <div className="flex h-64 items-center justify-center">
              <LoadingState label="Loading alerts..." />
            </div>
          ) : error ? (
            <div className="flex h-64 flex-col items-center justify-center gap-3">
              <p className="text-[13px] text-destructive">Error loading alerts</p>
              <p className="max-w-md text-center text-[12px] text-muted-foreground">
                {error instanceof Error ? error.message : String(error)}
              </p>
            </div>
          ) : isEmptyProject ? (
            <AlertsOnboarding projectId={projectId} />
          ) : isEmptySearch ? (
            <div className="flex h-64 flex-col items-center justify-center gap-3">
              <p className="text-[13px] text-muted-foreground">
                No alerts match &ldquo;{state.keyword}&rdquo;
              </p>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-[12px]"
                onClick={() => updateKeyword("")}
              >
                Clear search
              </Button>
            </div>
          ) : (
            <>
              {statusMutation.error && (
                <p className="border-b border-border px-4 py-2 text-[12px] text-destructive">
                  {statusMutation.error.message}
                </p>
              )}
              <AlertsTable
                alerts={alerts}
                projectId={projectId}
                readOnly={!canEdit}
                workspaceId={canEdit ? options.workspaceId : undefined}
                onToggleStatus={handleToggleStatus}
                onDelete={(alert) =>
                  setDeleteTarget({
                    id: alert.id,
                    name: alert.name,
                    hasOpenPage: hasOutstandingAlertPage(alert),
                  })
                }
                isStatusPending={statusMutation.isPending}
              />
            </>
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

      {deleteTarget && canEdit && (
        <DeleteAlertDialog
          alertName={deleteTarget.name}
          hasOpenPage={deleteTarget.hasOpenPage}
          isOpen={true}
          onClose={() => setDeleteTarget(null)}
          onConfirm={handleDeleteConfirm}
          isDeleting={deleteMutation.isPending}
          error={deleteMutation.error}
        />
      )}
    </div>
  );
}
