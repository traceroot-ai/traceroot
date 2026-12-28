"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import { CheckCircle2, Circle, CircleDot, CircleSlash, Clock, FileText } from "lucide-react";
import type { RepairAttemptRead } from "@traceroot/core/repair-attempts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { LoadingState } from "@/components/ui/loading-state";
import { cn, formatDate } from "@/lib/utils";
import { RepairRequestError, repairEvidenceUrl, type RepairAvailability } from "../api";
import {
  useApproveRepair,
  useCancelRepair,
  useRepairAttempt,
  useRepairAvailability,
  useRepairCandidate,
} from "../hooks";
import {
  approveErrorWording,
  attemptStages,
  blockerWording,
  candidateErrorWording,
  reasonWording,
  stateWording,
  type Stage,
} from "../wording";
import { CandidateDiff, hiddenCharactersIn } from "./CandidateDiff";
import { CiStatusPanel } from "./CiStatusPanel";

const CANCELLABLE = new Set(["pending", "reproducing", "verifying"]);
const STOPPED = new Set(["not_reproduced", "blocked", "interrupted", "expired"]);
const LEASED = new Set(["reproducing", "verifying", "publishing"]);

const short = (sha: string, n = 12) => sha.slice(0, n);

function Section({
  title,
  children,
  className,
}: {
  title: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("flex min-w-0 flex-col gap-3 border-b border-border p-4", className)}>
      <h2 className="text-[13px] font-medium">{title}</h2>
      {children}
    </section>
  );
}

const STAGE_ICON: Record<Stage["status"], React.ReactNode> = {
  done: <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />,
  running: <CircleDot className="h-4 w-4 animate-pulse text-info" aria-hidden />,
  waiting: <Clock className="h-4 w-4 text-warning" aria-hidden />,
  stopped: <CircleSlash className="h-4 w-4 text-danger" aria-hidden />,
  todo: <Circle className="h-4 w-4 text-muted-foreground" aria-hidden />,
};
const STAGE_STATUS_TEXT: Record<Stage["status"], string> = {
  done: "Done",
  running: "Running",
  waiting: "Waiting",
  stopped: "Stopped here",
  todo: "Not reached",
};

function Stages({ attempt }: { attempt: RepairAttemptRead }) {
  return (
    <ol aria-label="Progress" className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-4">
      {attemptStages(attempt).map((stage) => (
        <li
          key={stage.key}
          className="flex items-center gap-2 text-[13px]"
          data-status={stage.status}
        >
          {STAGE_ICON[stage.status]}
          <span>{stage.label}</span>
          <span className="text-[12px] text-muted-foreground">
            {STAGE_STATUS_TEXT[stage.status]}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** Retained files a member can open, grouped by the run they came from. */
const PROOF_GROUPS: { title: string; kinds: { kind: string; label: string }[] }[] = [
  {
    title: "What the attempt started from",
    kinds: [
      { kind: "original_case", label: "Original case" },
      { kind: "baseline_run", label: "Reviewed baseline run" },
      { kind: "baseline_cases", label: "Reviewed baseline cases" },
    ],
  },
  {
    title: "Original case on the base commit",
    kinds: [
      { kind: "setup_output", label: "npm ci output" },
      { kind: "reproduction_run", label: "Run file" },
      { kind: "reproduction_cases", label: "Case results" },
      { kind: "reproduction_output", label: "Output" },
    ],
  },
  {
    title: "Original case with the change",
    kinds: [
      { kind: "verification_run", label: "Run file" },
      { kind: "verification_cases", label: "Case results" },
      { kind: "verification_output", label: "Output" },
    ],
  },
  {
    title: "Healthy cases with the change, against the reviewed baseline",
    kinds: [
      { kind: "gate_run", label: "Run file" },
      { kind: "gate_cases", label: "Case results" },
      { kind: "gate_output", label: "Output" },
    ],
  },
];

function Proof({ attempt }: { attempt: RepairAttemptRead }) {
  const receipts = new Map(attempt.receipts.map((r) => [r.kind, r]));
  const sealed = new Set(attempt.verification ? Object.keys(attempt.verification.receipts) : []);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {attempt.verification ? (
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="success">Original case passes with the change</Badge>
          <Badge variant="success">Healthy gate passes against the reviewed baseline</Badge>
        </div>
      ) : null}
      <p className="text-[12px] text-muted-foreground">
        These files are what the attempt retained, read back by digest. Files marked sealed are the
        proof an approval binds; they never change. Evaluation runs elsewhere in TraceRoot can be
        rescored or edited later and are not part of this proof.
      </p>
      {PROOF_GROUPS.map((group) => {
        const present = group.kinds.filter((k) => receipts.has(k.kind));
        if (present.length === 0) return null;
        return (
          <div key={group.title} className="flex min-w-0 flex-col gap-1">
            <h3 className="text-[12px] font-medium text-muted-foreground">{group.title}</h3>
            <ul className="flex min-w-0 flex-col gap-1">
              {present.map(({ kind, label }) => {
                const receipt = receipts.get(kind)!;
                return (
                  <li key={kind} className="flex min-w-0 flex-wrap items-center gap-2 text-[13px]">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    {receipt.expired ? (
                      <span className="text-muted-foreground">{label} (expired)</span>
                    ) : (
                      <a
                        href={repairEvidenceUrl(attempt.projectId, attempt.id, kind)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-brand hover:underline"
                      >
                        {label}
                      </a>
                    )}
                    {receipt.exitCode !== null && (
                      <span className="text-[12px] text-muted-foreground">
                        exit {receipt.exitCode}
                      </span>
                    )}
                    <span
                      className="font-mono text-[12px] text-muted-foreground"
                      title={receipt.sha256}
                    >
                      {short(receipt.sha256)}
                    </span>
                    {sealed.has(kind) && <Badge variant="outline">Sealed</Badge>}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

function approveDisabledReason(params: {
  availability: RepairAvailability | undefined;
  attempt: RepairAttemptRead;
  refreshFailed: boolean;
  candidateReady: boolean;
  sealMatches: boolean;
  reviewed: number;
  total: number;
}): string | null {
  const { availability, attempt } = params;
  if (!availability) return "Checking whether you can approve…";
  if (!availability.actions.approve) {
    if (availability.reason === "repairs_disabled")
      return "Repairs are turned off for this project.";
    if (availability.reason === "read_only") {
      return "You can review this change, but only members can approve it, and never while impersonating.";
    }
    return "The agent service cannot publish an approved change right now.";
  }
  if (!attempt.approval.ready) return attempt.approval.blockers.map(blockerWording).join(" ");
  if (params.refreshFailed)
    return "The attempt could not be refreshed. Reload the page to approve.";
  if (!params.candidateReady) return "The change has not loaded.";
  if (!params.sealMatches) return "The change shown is not the attempt's current verified change.";
  if (params.total === 0 || params.reviewed < params.total) {
    return `Scroll to the end of every changed file to approve (${params.reviewed} of ${params.total} seen to the end).`;
  }
  return null;
}

function Change({
  attempt,
  availability,
  refreshFailed,
}: {
  attempt: RepairAttemptRead;
  availability: RepairAvailability | undefined;
  refreshFailed: boolean;
}) {
  const seal = attempt.verification?.seal ?? null;
  const candidate = useRepairCandidate(attempt.projectId, attempt.id, seal);
  const approve = useApproveRepair(attempt.projectId, attempt.id);
  const [reviewed, setReviewed] = useState(0);
  const onReviewedChange = useCallback((n: number) => setReviewed(n), []);
  // A new review round (after a stale refusal) remounts the diff: every file again.
  const [round, setRound] = useState(0);

  if (!seal) {
    // Waiting for approval with no verified change: say why rather than show nothing.
    if (attempt.state !== "awaiting_approval") return null;
    return (
      <Section title="The change">
        <p role="status" className="text-[13px] text-danger">
          The verified change is no longer available, so it cannot be approved.{" "}
          {attempt.approval.blockers.map(blockerWording).join(" ")}
        </p>
      </Section>
    );
  }
  const review = candidate.data;
  const awaiting = attempt.state === "awaiting_approval";
  const disabledReason = awaiting
    ? approveDisabledReason({
        availability,
        attempt,
        refreshFailed,
        candidateReady: !!review,
        sealMatches: review?.seal === seal,
        reviewed,
        total: review?.files.length ?? 0,
      })
    : null;
  const error = approve.error instanceof RepairRequestError ? approve.error : null;
  const hiddenFiles = review ? review.files.filter((f) => hiddenCharactersIn(f) > 0).length : 0;

  return (
    <Section title="The change">
      {candidate.isPending ? (
        <LoadingState label="Loading the verified change..." />
      ) : candidate.error ? (
        <p role="alert" className="text-[13px] text-danger">
          {candidate.error instanceof RepairRequestError
            ? candidateErrorWording(candidate.error.status, candidate.error.reason)
            : candidateErrorWording(0, null)}
        </p>
      ) : review ? (
        <>
          <p className="text-[12px] text-muted-foreground">
            {review.files.length} {review.files.length === 1 ? "file" : "files"} changed on base
            commit <span className="font-mono">{short(review.baseSha)}</span>. This is the retained
            diff, checked against the sealed change that verification ran and publishing writes:
            every line it shows as added or kept is the change&apos;s own, and its removed lines
            rebuild the exact base the change was made from.
          </p>
          <CandidateDiff
            key={`${review.seal}:${round}`}
            files={review.files}
            onReviewedChange={onReviewedChange}
          />
        </>
      ) : null}

      {awaiting && (
        <div className="flex flex-col gap-2 rounded border border-border p-3">
          {hiddenFiles > 0 && (
            <p
              role="alert"
              className="rounded border border-warning-border bg-warning-soft p-2 text-[12px] text-foreground"
            >
              The change contains hidden or bidirectional characters in {hiddenFiles}{" "}
              {hiddenFiles === 1 ? "file" : "files"}, each shown as its code point. Check what each
              one does before approving: they can make code read differently from how it runs.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button
              disabled={disabledReason !== null || approve.isPending}
              onClick={() =>
                review &&
                approve.mutate(
                  { rowVersion: attempt.rowVersion, seal: review.seal },
                  {
                    onError: (refusal) => {
                      if (
                        refusal instanceof RepairRequestError &&
                        refusal.status === 409 &&
                        refusal.reason === "stale"
                      ) {
                        setRound((n) => n + 1);
                      }
                    },
                  },
                )
              }
            >
              {approve.isPending ? "Approving…" : "Approve and open a pull request"}
            </Button>
            {disabledReason && (
              <span className="text-[12px] text-muted-foreground">{disabledReason}</span>
            )}
          </div>
          <p className="text-[12px] text-muted-foreground">
            Approving records you as the member who approved this exact change. TraceRoot then
            writes it to a new branch and opens a pull request. It never merges.
          </p>
          {error && (
            <p role="alert" className="text-[13px] text-danger">
              {approveErrorWording(error)}
            </p>
          )}
        </div>
      )}
      {attempt.approvalRecord && (
        <p className="text-[13px]">Approved {formatDate(attempt.approvalRecord.approvedAt)}.</p>
      )}
    </Section>
  );
}

function Publication({ attempt }: { attempt: RepairAttemptRead }) {
  const { publication } = attempt;
  if (!publication) return null;
  return (
    <Section title="Pull request">
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px]">
        <dt className="text-muted-foreground">Branch</dt>
        <dd className="truncate font-mono text-[12px]">{publication.branch}</dd>
        {publication.commitSha && (
          <>
            <dt className="text-muted-foreground">Commit</dt>
            <dd className="font-mono text-[12px]">{short(publication.commitSha)}</dd>
          </>
        )}
      </dl>
      {publication.pullRequest && attempt.state === "published" ? (
        <CiStatusPanel
          projectId={attempt.projectId}
          attemptId={attempt.id}
          pullRequest={publication.pullRequest}
        />
      ) : publication.pullRequest ? (
        <a
          href={publication.pullRequest.url}
          target="_blank"
          rel="noopener noreferrer"
          className="w-fit text-[13px] text-brand hover:underline"
        >
          Pull request #{publication.pullRequest.number}
        </a>
      ) : (
        <p className="text-[13px] text-muted-foreground">No pull request has been opened yet.</p>
      )}
    </Section>
  );
}

function Source({ attempt }: { attempt: RepairAttemptRead }) {
  const { input } = attempt;
  if (!input) {
    return (
      <Section title="Source">
        <p className="text-[13px] text-muted-foreground">
          This attempt was started by a newer version of TraceRoot, so its details cannot be shown
          here.
        </p>
      </Section>
    );
  }
  const { source, repository, recipe, reviewedBaseline, originalAssertion } = input;
  const row = (label: string, value: React.ReactNode) => (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{value}</dd>
    </>
  );
  return (
    <Section title="Source">
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-[13px]">
        {row(
          "Trace",
          <Link
            href={`/projects/${encodeURIComponent(attempt.projectId)}/traces?traceId=${encodeURIComponent(source.traceId)}`}
            className="font-mono text-[12px] text-brand hover:underline"
          >
            {source.traceId}
          </Link>,
        )}
        {source.findingId &&
          row("Finding", <span className="font-mono text-[12px]">{source.findingId}</span>)}
        {row(
          "Original case",
          <span className="font-mono text-[12px]">{originalAssertion.caseId}</span>,
        )}
        {row(
          "Repository",
          <span>
            {repository.owner}/{repository.name} at {repository.baseRef}{" "}
            <span className="font-mono text-[12px] text-muted-foreground">
              {short(repository.baseSha)}
            </span>
          </span>,
        )}
        {row(
          "Recipe",
          <span>
            <span className="font-mono text-[12px]">{recipe.configPath}</span>, harness version{" "}
            {recipe.harness.version}
          </span>,
        )}
        {row(
          "Reviewed baseline",
          <span>
            <span className="font-mono text-[12px]">{reviewedBaseline.runPath}</span>, last changed
            in{" "}
            <span className="font-mono text-[12px]">
              {short(reviewedBaseline.lastChangedCommit)}
            </span>
            , confirmed {formatDate(attempt.baselineConfirmedAt)}
          </span>,
        )}
        {row("Evidence kept until", formatDate(attempt.evidenceExpiresAt))}
      </dl>
    </Section>
  );
}

function NotShown({ error }: { error: unknown }) {
  const status = error instanceof RepairRequestError ? error.status : 0;
  const text =
    status === 404
      ? "This repair attempt does not exist in this project."
      : status === 403
        ? "Repair attempts are not available to you in this workspace."
        : "The repair attempt could not be loaded. Reload the page to try again.";
  return (
    <div className="flex h-64 items-center justify-center p-4">
      <p role="alert" className="text-[13px] text-muted-foreground">
        {text}
      </p>
    </div>
  );
}

/**
 * One repair attempt: its progress, why it stopped, the retained proof, the
 * verified change and its approval, and the pull request with its required check.
 * Read-only for anyone the server would refuse a write.
 */
export function RepairAttemptView({
  projectId,
  attemptId,
}: {
  projectId: string;
  attemptId: string;
}) {
  const query = useRepairAttempt(projectId, attemptId);
  const availability = useRepairAvailability(projectId, !!query.data);
  const cancel = useCancelRepair(projectId, attemptId);
  const attempt = query.data;

  if (query.isPending) {
    return (
      <div className="flex h-64 items-center justify-center">
        <LoadingState label="Loading repair attempt..." />
      </div>
    );
  }
  if (!attempt) return <NotShown error={query.error} />;

  const wording = stateWording(attempt.state);
  const refreshFailed = query.isError;
  const canCancel = availability.data?.actions.cancel === true && CANCELLABLE.has(attempt.state);

  return (
    <div className="flex min-w-0 flex-col text-[13px]">
      <div className="flex min-w-0 flex-col gap-2 border-b border-border p-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge variant={wording.tone}>{wording.label}</Badge>
          <span className="font-mono text-[12px] text-muted-foreground">{attempt.id}</span>
          <CopyButton value={attempt.id} />
          <span className="text-[12px] text-muted-foreground">
            Started {formatDate(attempt.createTime)} · last change{" "}
            {formatDate(attempt.lastStateChangeAt)}
          </span>
          {canCancel && (
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              disabled={cancel.isPending}
              onClick={() => cancel.mutate()}
            >
              {cancel.isPending ? "Cancelling…" : "Cancel attempt"}
            </Button>
          )}
        </div>
        <p>{wording.description}</p>
        {STOPPED.has(attempt.state) && attempt.state !== "expired" && (
          <p role="status" className="text-danger">
            {reasonWording(attempt.stateReason)}
          </p>
        )}
        {LEASED.has(attempt.state) && !attempt.leaseLive && (
          <p className="text-[12px] text-muted-foreground">
            No worker holds this attempt right now. It resumes when one does, or ends as
            interrupted.
          </p>
        )}
        {refreshFailed && (
          <p role="alert" className="text-[12px] text-warning">
            Could not refresh this attempt. Showing it as last read at{" "}
            {formatDate(new Date(query.dataUpdatedAt).toISOString())}.
          </p>
        )}
        {cancel.error instanceof RepairRequestError && (
          <p role="alert" className="text-[12px] text-danger">
            {cancel.error.status === 409
              ? "This attempt has nothing left to cancel."
              : `The cancel failed: ${cancel.error.message}`}
          </p>
        )}
        <Stages attempt={attempt} />
      </div>
      <div className="grid min-w-0 grid-cols-1 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="min-w-0 lg:border-r lg:border-border">
          <Change
            attempt={attempt}
            availability={availability.data}
            refreshFailed={refreshFailed}
          />
          <Publication attempt={attempt} />
          <Section title="Proof">
            <Proof attempt={attempt} />
          </Section>
        </div>
        <div className="min-w-0">
          <Source attempt={attempt} />
        </div>
      </div>
    </div>
  );
}
