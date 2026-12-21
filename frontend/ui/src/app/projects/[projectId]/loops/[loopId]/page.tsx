"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { PageBackHeader } from "@/features/dashboards/components/PageBackHeader";
import { LoadingState } from "@/components/ui/loading-state";
import { ListPagination } from "@/components/list-pagination";
import { useLayout } from "@/components/layout/layout-context";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { useProject } from "@/features/projects/hooks";
import { DeleteLoopDialog } from "@/features/loops/components/delete-loop-dialog";
import { LoopActionsMenu } from "@/features/loops/components/loop-actions-menu";
import { LoopRunsTable } from "@/features/loops/components/loop-runs-table";
import { RunLoop } from "@/features/loops/components/run-loop";
import { LoopNoticeList } from "@/features/loops/components/loop-notice-list";
import { FirstLookReview } from "@/features/loops/components/first-look-review";
import {
  isActiveRun,
  useDeleteLoop,
  useLoop,
  useLoopRun,
  useLoopRuns,
  useRunLoop,
  useSetLoopStatus,
} from "@/features/loops/hooks/use-loops";
import { formatInZone } from "@/features/loops/loop-display";
import { useWorkspace } from "@/features/workspaces/hooks";
import { useListPageState } from "@/lib/hooks/use-list-page-state";
import { useListReturnHref } from "@/lib/hooks/use-list-return";
import type { LoopRunDto } from "@traceroot/core/loops/pure";
import { PlanType } from "@traceroot/core";
import { loopNotices } from "./loop-notices";

export default function LoopDetailPage() {
  const params = useParams();
  const router = useRouter();
  const projectId = params.projectId as string;
  const loopId = params.loopId as string;
  // `?run=<id>`: a signal's "Seen in run #n" link, which opens that run's transcript.
  const searchParams = useSearchParams();
  const linkedRunId = searchParams.get("run");
  // `?review=<id>`: a First look email's link to that run's review.
  const reviewRunId = searchParams.get("review");
  const [deleteOpen, setDeleteOpen] = useState(false);

  // Page and page size live in the URL.
  const { state, updateLimit, goToPage } = useListPageState();

  // Back to the list on the page it was left on.
  const listPath = `/projects/${projectId}/loops`;
  const listHref = useListReturnHref(`loops:${projectId}`, listPath);

  const { data: project } = useProject(projectId);
  const { data: loop, isLoading, error } = useLoop(projectId, loopId);
  // A queued or running run: Run now waits, and the runs refetch quietly until it ends.
  const active = isActiveRun(loop?.lastRun);
  const runs = useLoopRuns(projectId, loopId, {
    page: state.page,
    limit: state.limit,
    poll: active,
  });
  // Whether the Free plan's Loop runs are used up: runs are skipped as blocked until it upgrades.
  // Only a Free workspace is held to the flag, as the run route and the worker do.
  const { data: workspace } = useWorkspace(project?.workspace_id ?? "");
  const planBlocked = workspace?.loopBlocked === true && workspace.billingPlan === PlanType.FREE;
  const statusMutation = useSetLoopStatus(projectId);
  const runMutation = useRunLoop(projectId, loopId);
  const deleteMutation = useDeleteLoop(projectId);
  const { openAiSession } = useLayout();

  // The linked run from the loaded page, or by id when it is on another page.
  const linkedOnPage = runs.data?.data.find((r) => r.id === linkedRunId);
  const linkedById = useLoopRun(
    projectId,
    loopId,
    linkedRunId && !runs.isLoading && !linkedOnPage ? linkedRunId : null,
  );
  const linkedRun = linkedRunId ? (linkedOnPage ?? linkedById.data) : undefined;

  // The First look review: the linked run's (nothing while it loads, or if it
  // is gone), else the newest First look run on this page. Other runs, and
  // other Loops, show no review.
  const reviewOnPage = runs.data?.data.find((r) => r.id === reviewRunId);
  const reviewById = useLoopRun(
    projectId,
    loopId,
    reviewRunId && !runs.isLoading && !reviewOnPage ? reviewRunId : null,
  );
  const reviewRun = reviewRunId
    ? (reviewOnPage ?? reviewById.data)
    : runs.data?.data.find((r) => r.trigger === "first_look" && r.summary);

  // The transcript opens in the assistant rail, which loads the run's session.
  const openTranscript = useCallback(
    (run: LoopRunDto) => {
      if (run.sessionId) openAiSession(run.sessionId);
    },
    [openAiSession],
  );
  // Open the linked run's transcript once it has one; a refetch of the same run does not reopen it.
  const linkedSessionId = linkedRun?.sessionId;
  useEffect(() => {
    if (linkedSessionId) openAiSession(linkedSessionId);
  }, [linkedSessionId, openAiSession]);

  const stopped = loop ? loop.status !== "active" : false;

  const notices = loopNotices({
    loop,
    planBlocked,
    workspaceId: project?.workspace_id,
    linkedRun,
    linkedRunNotFound: !!linkedRunId && !!linkedById.error,
    errors: [runMutation.error, statusMutation.error],
  });

  const actions = loop ? (
    <>
      <RunLoop
        onRun={() => runMutation.mutate()}
        isPending={runMutation.isPending}
        active={active}
        running={loop.lastRun?.status === "running"}
        planBlocked={planBlocked}
        paused={stopped}
      />
      <LoopActionsMenu
        projectId={projectId}
        loop={loop}
        onToggleStatus={() =>
          statusMutation.mutate({ loopId: loop.id, action: stopped ? "resume" : "pause" })
        }
        onDelete={() => setDeleteOpen(true)}
        isStatusPending={statusMutation.isPending}
        fromDetail
      />
    </>
  ) : undefined;

  const runRows = runs.data?.data ?? [];

  return (
    <div className="relative flex h-full text-[13px]">
      <ProjectBreadcrumb projectId={projectId} />
      <div className="flex flex-1 flex-col overflow-hidden">
        <PageBackHeader
          backHref={listHref}
          backLabel="Loops"
          title={loop?.name ?? "Loop"}
          actions={actions}
        />
        {isLoading ? (
          <div className="flex h-64 items-center justify-center">
            <LoadingState label="Loading loop..." />
          </div>
        ) : error || !loop ? (
          <div className="flex h-64 flex-col items-center justify-center gap-3">
            <p className="text-[13px] text-destructive">
              {error instanceof Error ? error.message : "Loop not found"}
            </p>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <LoopNoticeList notices={notices} />

            <div className="flex-1 overflow-auto bg-background">
              {reviewRun?.trigger === "first_look" && (
                <FirstLookReview run={reviewRun} projectId={projectId} />
              )}
              {runs.isLoading ? (
                <div className="flex h-64 items-center justify-center">
                  <LoadingState label="Loading runs..." />
                </div>
              ) : runs.error ? (
                <div className="flex h-64 flex-col items-center justify-center gap-3">
                  <p className="text-[13px] text-destructive">Error loading runs</p>
                </div>
              ) : runRows.length === 0 ? (
                <div className="flex h-64 flex-col items-center justify-center gap-3">
                  <p className="text-[13px] text-muted-foreground">No runs yet</p>
                  <p className="text-[12px] text-muted-foreground">
                    {loop.status === "active" && loop.nextRunAt
                      ? `The first scheduled run is ${formatInZone(
                          new Date(loop.nextRunAt),
                          loop.schedule.kind === "interval" ? null : loop.schedule.timezone,
                        )}. `
                      : "No run is scheduled while the loop is paused. "}
                    {!stopped && "Use Run now to start one."}
                  </p>
                </div>
              ) : (
                <LoopRunsTable
                  runs={runRows}
                  onOpenTranscript={openTranscript}
                  highlightRunId={linkedRunId}
                />
              )}
            </div>

            <ListPagination
              page={state.page}
              limit={state.limit}
              total={runs.data?.meta.total ?? 0}
              onPageChange={goToPage}
              onLimitChange={updateLimit}
            />
          </div>
        )}
      </div>

      {loop && (
        <DeleteLoopDialog
          loopName={loop.name}
          isOpen={deleteOpen}
          onClose={() => {
            setDeleteOpen(false);
            deleteMutation.reset();
          }}
          onConfirm={() =>
            deleteMutation.mutate(loop.id, { onSuccess: () => router.push(listHref) })
          }
          isDeleting={deleteMutation.isPending}
          error={deleteMutation.error}
        />
      )}
    </div>
  );
}
