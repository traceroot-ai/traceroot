"use client";

import { ExternalLink } from "lucide-react";
import type { RepairPublication } from "@traceroot/core/repair-attempts";
import { Badge } from "@/components/ui/badge";
import { formatDate } from "@/lib/utils";
import { useRepairCiStatus } from "../hooks";
import { ciSummary, CI_STATE_WORDING } from "../wording";

type PullRequest = NonNullable<RepairPublication["pullRequest"]>;

/**
 * The published pull request and its required check. The link comes from the
 * attempt's own record, so it stays when the check cannot be read.
 */
export function CiStatusPanel({
  projectId,
  attemptId,
  pullRequest,
}: {
  projectId: string;
  attemptId: string;
  pullRequest: PullRequest;
}) {
  const ci = useRepairCiStatus(projectId, attemptId, true);
  const status = ci.data;
  const summary = status ? ciSummary(status) : null;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <a
        href={pullRequest.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex w-fit items-center gap-1 text-[13px] font-medium text-brand hover:underline"
      >
        Pull request #{pullRequest.number}
        <ExternalLink className="h-3.5 w-3.5" />
      </a>

      {ci.isPending ? (
        <p className="text-[13px] text-muted-foreground">Reading the required check…</p>
      ) : !summary || !status ? (
        <div className="flex flex-col gap-1">
          <Badge variant="default" className="w-fit">
            {CI_STATE_WORDING.unavailable.label}
          </Badge>
          <p className="text-[13px] text-muted-foreground">
            TraceRoot could not read the check for this pull request. The pull request itself is
            unaffected.
          </p>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={summary.tone}>{summary.label}</Badge>
            <span className="text-[12px] text-muted-foreground">
              {status.check.jobName} in {status.check.workflowPath} · read{" "}
              {formatDate(status.checkedAt)}
            </span>
          </div>
          <p className="text-[13px]">{summary.description}</p>
          {status.detail && <p className="text-[13px] text-muted-foreground">{status.detail}</p>}
          <p className="text-[13px] text-muted-foreground">{summary.required}</p>
          {summary.notes.length > 0 && (
            <ul className="list-disc pl-5 text-[13px] text-muted-foreground">
              {summary.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
          {status.runs.length > 0 && (
            <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[12px]">
              {status.runs.map((run) =>
                run.url ? (
                  <li key={`${run.runId}-${run.runAttempt}`}>
                    <a
                      href={run.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-brand hover:underline"
                    >
                      Run {run.runId} (attempt {run.runAttempt}): {run.conclusion ?? run.status}
                    </a>
                  </li>
                ) : null,
              )}
            </ul>
          )}
        </div>
      )}

      <p className="text-[12px] text-muted-foreground">
        The repair gate job in CI runs the healthy cases against the reviewed baseline. It does not
        run the original case again; that was verified before approval. TraceRoot reads the job it
        recorded, not every check with the same name, so this status is what TraceRoot shows, not
        what GitHub lets merge.
      </p>
    </div>
  );
}
