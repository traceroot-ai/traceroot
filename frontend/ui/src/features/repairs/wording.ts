/**
 * What the repair pages say about an attempt, its CI check and a refused request.
 * Every state, CI value and refusal the services define has its own wording here;
 * a value this build does not know reads as unknown, never as passing.
 */
import type {
  RepairAttemptRead,
  RepairAttemptState,
  RepairCiNote,
  RepairCiRequired,
  RepairCiState,
  RepairCiStatus,
} from "@traceroot/core/repair-attempts";

export type Tone = "default" | "info" | "success" | "warning" | "danger";

export const REPAIR_STATE_WORDING: Record<
  RepairAttemptState,
  { label: string; tone: Tone; description: string }
> = {
  pending: {
    label: "Queued",
    tone: "info",
    description: "Waiting for a worker to run the original case on the base commit.",
  },
  reproducing: {
    label: "Reproducing",
    tone: "info",
    description: "Running the original case on the base commit in a sandbox.",
  },
  reproduced: {
    label: "Reproduced",
    tone: "info",
    description:
      "The original case fails on the base commit. Waiting to make one change and verify it.",
  },
  not_reproduced: {
    label: "Not reproduced",
    tone: "default",
    description:
      "The original case passed on the base commit, so there was no failure to repair. Nothing was changed.",
  },
  verifying: {
    label: "Verifying",
    tone: "info",
    description:
      "Making one change, then running the original case and the healthy cases against it in a fresh sandbox.",
  },
  verified: {
    label: "Verified",
    tone: "info",
    description:
      "The change passed the original case and the healthy gate. Preparing it for review.",
  },
  awaiting_approval: {
    label: "Awaiting approval",
    tone: "warning",
    description:
      "The change is verified. A member reviews the exact diff below and approves it before anything is written to GitHub.",
  },
  publishing: {
    label: "Publishing",
    tone: "info",
    description: "Writing the approved change to a new branch and opening a pull request.",
  },
  published: {
    label: "Published",
    tone: "success",
    description: "The approved change is on a pull request. Merging it stays with your team.",
  },
  blocked: {
    label: "Blocked",
    tone: "danger",
    description:
      "The attempt stopped. Nothing more runs for it; start a new one after fixing the cause.",
  },
  interrupted: {
    label: "Interrupted",
    tone: "danger",
    description:
      "The worker running this attempt stopped before it finished, so its result is unknown. Start a new attempt.",
  },
  expired: {
    label: "Expired",
    tone: "default",
    description:
      "This attempt's evidence was deleted at the end of its retention, so it cannot continue. Start a new attempt.",
  },
};

export function stateWording(state: string): { label: string; tone: Tone; description: string } {
  if (Object.hasOwn(REPAIR_STATE_WORDING, state)) {
    return REPAIR_STATE_WORDING[state as RepairAttemptState];
  }
  return {
    label: "Unknown state",
    tone: "default",
    description: `This attempt is in a state this version of TraceRoot does not know (${state}). Nothing can be done with it here.`,
  };
}

/**
 * Why an attempt stopped, or why a start check refused, by reason code: every code
 * the worker, the agent service and the shared repair rules write. A code missing
 * here is shown as itself (see `reasonWording`).
 */
const REASON_WORDING: Record<string, string> = {
  // Stopping, time and workers
  cancelled: "A member cancelled the attempt.",
  deadline: "The stage ran out of time.",
  timeout: "A run in the sandbox timed out.",
  lease_lost: "The worker lost its hold on the attempt.",
  lease_expired:
    "The worker running this attempt stopped renewing its hold, so the attempt ended as interrupted.",
  dispatch_expired: "The attempt waited too long for a worker to start it.",
  repairs_disabled: "Repairs are turned off for this project.",
  input_unsupported:
    "The attempt was started by a newer version of TraceRoot, which this service cannot run.",
  unsupported_input_version: "The attempt was started by a newer version of TraceRoot.",
  trace_expired: "The trace this repair starts from has expired.",
  // The agent service, as the worker saw it
  agent_unsupported: "The agent service on this deployment does not support repairs.",
  agent_unavailable: "The agent service did not answer.",
  agent_unreachable: "The worker could not reach the agent service.",
  agent_refused: "The agent service refused the worker's request.",
  agent_answer_invalid: "The agent service's answer could not be read.",
  agent_answer_mismatch:
    "The agent service answered for a different hold on the attempt, so its answer was not used.",
  agent_blocked: "The agent service stopped the attempt without a reason this version knows.",
  agent_error: "The agent service failed while running this stage.",
  agent_stopped: "The agent service stopped while running this stage.",
  // The repository and its recipe (start check, repeated before each stage)
  unsupported: "The repository does not have a supported repair recipe.",
  recipe_invalid: "The repair recipe in .traceroot/repair.json is not valid.",
  recipe_declares_env:
    "The repair recipe declares environment variables or keys; a repair runs with none.",
  recipe_entry_missing: "The recipe's adapter file is not at the base commit.",
  recipe_source_root_missing:
    "One of the recipe's source roots is not a folder at the base commit.",
  harness_not_allowlisted: "The recipe's harness is not a released TraceRoot repair harness.",
  base_not_on_branch: "The base commit is not on the repository's base branch.",
  wrong_base: "The repository download is not the pinned base commit.",
  wrong_repository: "The installation reaches a different repository than the attempt pinned.",
  wrong_installation: "The repository is now under a different GitHub App installation.",
  repository_changed: "The repository's name now belongs to a different repository.",
  repository_too_large: "The repository is larger than a repair can read.",
  too_large: "The repository's download is larger than a repair can read.",
  fetch_failed: "The repository could not be downloaded from GitHub.",
  unsafe_entry: "The repository holds a path or link that a repair cannot safely unpack.",
  export_attributes: "The repository's .gitattributes would change which files its download holds.",
  lockfile_unsupported: "The repository's lockfile is not a supported npm package-lock.json.",
  toolchain_pin_mismatch:
    "The repository's lockfile resolves the TraceRoot CLI, SDK or tsx to another version than repairs run.",
  npm_major_mismatch:
    "The recipe installs with an npm major version the repair sandbox does not have.",
  private_dependency: "A dependency needs a registry the sandbox cannot reach.",
  dataset_missing: "The pinned healthy dataset is not at the base commit.",
  dataset_invalid: "The healthy dataset is not one JSON object per line, each with a unique id.",
  baseline_history_missing: "The commit that last changed the reviewed baseline was not found.",
  baseline_unreadable: "The reviewed baseline cannot be read by the healthy gate.",
  baseline_not_comparable: "The healthy gate cannot compare a run against the reviewed baseline.",
  baseline_not_passing:
    "A case in the reviewed baseline does not pass; a reviewed baseline passes every case.",
  baseline_pair_mismatch: "The reviewed baseline's run file and case lines list different cases.",
  baseline_dataset_mismatch: "The reviewed baseline's cases are not the healthy dataset's.",
  // The gate workflow
  workflow_missing: "The recipe's gate workflow is not at the base commit.",
  workflow_disabled:
    "The gate workflow is disabled on GitHub, so the required check would never run.",
  workflow_unreadable: "The gate workflow is not a readable workflow file.",
  workflow_id_unavailable:
    "TraceRoot cannot read the gate workflow's id. The installation needs Actions read.",
  other_workflow_unreadable:
    "Another workflow file cannot be read, so the gate check's name cannot be shown to be unique.",
  check_name_not_unique: "Another job in the repository has the gate job's name.",
  workflow_check_name_invalid:
    "The required check's name must be printable ASCII of at most 128 characters.",
  workflow_triggers:
    "The gate workflow must run on pull_request, optionally merge_group, and nothing else.",
  workflow_trigger_filter:
    "A filter on the gate workflow's trigger could keep the gate from running on a repair pull request.",
  workflow_permissions: "The gate job must declare exactly contents: read permissions.",
  workflow_gate_job: "The gate job is not the single plain job the recipe describes.",
  workflow_gate_matrix: "The gate job uses a matrix; it must be a single job.",
  workflow_gate_reusable: "The gate job calls a reusable workflow; it must run its own steps.",
  workflow_gate_conditional:
    "The gate job or step can be skipped or forgiven, which would pass the check without the gate.",
  workflow_gate_env: "The gate job sets environment variables beyond the documented ones.",
  workflow_gate_shell: "The gate job sets a shell other than bash, or defaults it may not set.",
  workflow_gate_steps: "The gate job has steps other than the documented ones.",
  workflow_gate_command: "The gate step is not the documented traceroot evals run --gate command.",
  workflow_wiring: "A gate step setting is not wired to its documented value.",
  workflow_working_directory: "The gate job must run from the repository root.",
  workflow_checkout_layout:
    "The gate job's checkouts are not laid out as documented: the pull request once at the root, the base in its own folder.",
  workflow_checkout_credentials:
    "Every checkout in the gate job must set persist-credentials: false.",
  workflow_base_ref: "The gate job does not check out the base commit the documented way.",
  workflow_empty_base: "The gate job must stop on an empty base commit before checking it out.",
  workflow_baseline_not_from_base:
    "The gate job must read the reviewed baseline from its own checkout of the base commit, never the pull request's copy.",
  workflow_node_version:
    "The gate job must set up Node once, at the repair sandbox's exact version.",
  workflow_npm_ci:
    "The gate job must install dependencies with one npm ci step, after the checkout and the Node setup.",
  workflow_npm_upgrade:
    "The gate job installs a global package or changes npm; it must use the image's npm.",
  // The sandbox, the host and the pins
  egress_unrestricted:
    "The repair sandbox on this deployment can reach GitHub, where a repository's expected values could be read, so it makes no change for this repository.",
  image_unavailable: "The repair sandbox did not start.",
  preflight_failed: "The repair sandbox's image lacks the pinned Node, npm or a required tool.",
  transfer_failed: "Files could not be copied into or out of the repair sandbox.",
  toolchain_unavailable: "The pinned repair toolchain is not available.",
  toolchain_changed: "The host's TraceRoot CLI, SDK or tsx is not the pinned toolchain.",
  harness_changed: "The host ran a harness other than the pinned version.",
  gate_unreleased:
    "No TraceRoot CLI release that can run the healthy gate is pinned on this deployment yet, so no change can be verified.",
  pins_changed: "The repository's recipe or pins changed since the attempt started.",
  install_failed: "Installing dependencies with npm ci failed.",
  install_mismatch: "Verification installed dependencies differently from the reproduction.",
  harness_error: "The repair harness or the TraceRoot CLI could not run, or failed.",
  harness_timeout: "The repair harness did not finish in time.",
  // The original case and its runs
  original_case_passed: "The original case passed on the base commit.",
  original_case_failed: "The original case still fails with the change.",
  original_case_missing: "The original case is not retained as the attempt recorded it.",
  original_case_invalid: "The retained original case is not the case the attempt pinned.",
  reproduction_missing: "The attempt holds no retained reproduction to repair.",
  reproduction_setup_missing:
    "The reproduction's install output is not retained, so verification cannot compare with it.",
  not_reproduced: "The retained reproduction does not show the original case failing.",
  not_verifying: "The attempt was not at the stage this step runs in.",
  run_missing: "The run saved no run file.",
  run_unsupported: "The run file is not an evaluation run this version can read.",
  run_incomplete: "The run did not complete.",
  run_not_full: "The run was not a full run.",
  run_not_final: "The run file is not final.",
  run_inconsistent: "The run file and its case results disagree.",
  payloads_incomplete: "The run's payloads are not complete.",
  cases_missing: "The run saved no case results.",
  cases_unreadable: "The run's case results cannot be read.",
  case_missing: "The run's case results hold no case.",
  unexpected_cases: "The run's case results hold more than the one original case.",
  wrong_case: "The run's case is not the original case.",
  case_mismatch: "The run's case input or expected value is not the original case's.",
  case_errored: "The original case ended in an error instead of a result.",
  task_error: "The adapter failed on the original case.",
  scorer_error: "The harness scorer failed on the original case.",
  scorer_missing: "The original case has no harness score.",
  unexpected_scorer: "The run has scores other than the harness's one score.",
  score_not_boolean: "The harness score is not true or false.",
  scorer_version_mismatch: "The harness score comes from another harness version.",
  // The change
  controller_unavailable: "The model that makes the change is not configured on this deployment.",
  controller_limit: "The model that makes the change used all its tool calls without finishing.",
  controller_error: "The model call that makes the change failed.",
  candidate_error: "The change could not be made or read back from the sandbox.",
  capture_failed: "The sandbox's changed files could not be listed.",
  candidate_unstable: "The sandbox's files changed while the change was being read.",
  candidate_rejected: "The change breaks the rules for what a repair may change.",
  candidate_invalid: "The change could not be placed on the base as a valid change.",
  candidate_base_moved: "The base commit's files differ from the ones the attempt pinned.",
  // The healthy gate
  gate_regressed: "A healthy case that passes in the reviewed baseline fails with the change.",
  gate_refused: "The healthy gate refused to compare against the reviewed baseline.",
  healthy_case_failed: "A healthy case did not pass with the change.",
  gate_baseline_missing: "The TraceRoot CLI found no reviewed baseline run file at the path given.",
  gate_cases_mismatch: "The healthy gate ran cases other than the reviewed baseline's.",
  gate_cases_unreadable: "The healthy gate's case results cannot be read.",
  gate_exit_unknown: "The TraceRoot CLI exited with a code the healthy gate never uses.",
  gate_harness_failed: "The healthy cases could not run to the end.",
  gate_inconsistent: "The TraceRoot CLI exited 0, but its output does not show a passed gate.",
  gate_interrupted: "The healthy gate's run was interrupted.",
  gate_run_incomplete: "The healthy gate's run is not one whole, final run.",
  gate_run_missing: "The healthy gate saved no readable run files.",
  gate_usage: "The TraceRoot CLI refused the gate's arguments; it may predate the strict gate.",
  // Evidence and the seal
  evidence_missing: "Evidence this stage needs is not retained as the attempt recorded it.",
  evidence_unavailable: "Repair evidence storage did not answer.",
  evidence_expired: "The attempt's evidence has expired.",
  proof_missing: "The proof the agent service named is not retained as recorded.",
  proof_mismatch: "The retained proof does not match what the attempt recorded.",
  seal_mismatch: "The verified result's seal does not match its retained proof.",
  no_verified_candidate: "The attempt holds no verified change.",
  not_ready: "The attempt was no longer ready to publish.",
  // Approval and publication
  approval_stale: "The approval no longer matches the attempt.",
  approval_revoked: "The approval was withdrawn.",
  permissions_not_granted: "The GitHub App installation has not granted a permission repairs need.",
  github_unavailable: "GitHub did not answer.",
  branch_is_base: "The repair branch is the repository's base branch.",
  branch_mismatch: "The repair branch on GitHub is not the one this attempt wrote.",
  candidate_rules: "The approved change breaks the rules for what a repair may change.",
  candidate_base_mismatch: "A file the change touches is not the same at the base on GitHub.",
  tree_mismatch: "The files on GitHub are not the base with the approved change.",
  commit_mismatch: "The commit on GitHub is not the approved change on the pinned base.",
  pull_request_mismatch: "A pull request from the repair branch is not on the approved commit.",
  publication_unreadable: "The stored publication does not match this attempt's branch.",
  publication_expired:
    "The publication ran too long; only what already existed on GitHub was recorded.",
};

export function reasonWording(code: string | null, detail?: string | null): string {
  const known = code && Object.hasOwn(REASON_WORDING, code) ? REASON_WORDING[code] : null;
  if (known && detail) return `${known} ${detail}`;
  if (known) return known;
  if (detail) return detail;
  return code ? `Stopped with reason ${code}.` : "No reason was recorded.";
}

/** Why the verified change cannot be shown, from the candidate read's refusal. */
export function candidateErrorWording(status: number, reason: string | null): string {
  if (status === 410) {
    return "The change's evidence has expired, so it can no longer be shown or approved.";
  }
  if (status === 409 && reason === "evidence_mismatch") {
    return "The retained change no longer matches its recorded digest, so it cannot be shown or approved.";
  }
  if (status === 409 && reason === "evidence_missing") {
    return "The verified change is not retained as recorded, so it cannot be shown or approved.";
  }
  if (status === 409) {
    return "The retained change could not be checked against the verified candidate, so it cannot be shown or approved here.";
  }
  return "The change could not be loaded. Reload the page to try again.";
}

/** Why an attempt is not ready to approve, from its readiness blockers. */
export function blockerWording(blocker: string): string {
  const [code, kind] = blocker.split(":", 2);
  switch (code) {
    case "unknown_state":
      return "The attempt is in a state this version does not know.";
    case "not_awaiting_approval":
      return "The attempt is not waiting for approval.";
    case "unsupported_input_version":
      return "The attempt was started by a newer version of TraceRoot.";
    case "evidence_expired":
      return "The attempt's evidence has expired.";
    case "no_verified_candidate":
      return "The attempt holds no verified change.";
    case "missing_evidence":
      return `Proof file ${kind ?? "(unknown)"} is not retained.`;
    case "expired_evidence":
      return `Proof file ${kind ?? "(unknown)"} has expired.`;
    default:
      return `Not ready (${blocker}).`;
  }
}

/** An approval the route refused, by its 409 reason. */
export const APPROVE_CONFLICT_WORDING: Record<
  "not_ready" | "already_approved" | "not_awaiting_approval" | "stale" | "proof_changed",
  string
> = {
  not_ready: "This attempt cannot be approved yet.",
  already_approved: "This attempt was already approved. The page now shows its current state.",
  not_awaiting_approval:
    "This attempt is no longer waiting for approval. The page now shows its current state.",
  stale:
    "The attempt changed while you were reviewing it. The page has reloaded it; review the change again before approving.",
  proof_changed:
    "The verified proof changed since the page loaded it. Review the new diff before approving.",
};

export function approveErrorWording(error: {
  status: number;
  reason: string | null;
  blockers: string[];
  message: string;
}): string {
  if (
    error.status === 409 &&
    error.reason &&
    Object.hasOwn(APPROVE_CONFLICT_WORDING, error.reason)
  ) {
    const text = APPROVE_CONFLICT_WORDING[error.reason as keyof typeof APPROVE_CONFLICT_WORDING];
    return error.blockers.length > 0
      ? `${text} ${error.blockers.map(blockerWording).join(" ")}`
      : text;
  }
  if (error.status === 503) {
    return "The agent service cannot publish an approved change right now. Nothing was recorded; try again later.";
  }
  if (error.status === 403) {
    return "You cannot approve repairs here. Members approve them while repairs are on for the project.";
  }
  if (error.status === 404) return "This repair attempt no longer exists.";
  return `The approval failed: ${error.message}`;
}

// ---------------------------------------------------------------------------
// CI
// ---------------------------------------------------------------------------

export const CI_STATE_WORDING: Record<RepairCiState, { label: string; description: string }> = {
  passed: {
    label: "Check passed",
    description: "Every run of the repair gate job on the pull request's head commit succeeded.",
  },
  pending: {
    label: "Check running",
    description: "The repair gate job has not finished on the pull request's head commit.",
  },
  failed: {
    label: "Check failed",
    description: "The repair gate job failed, timed out or was cancelled.",
  },
  blocked: {
    label: "Check waiting",
    description:
      "The repair gate job cannot finish without someone acting: it waits for approval to run, was skipped, or ended neutral.",
  },
  missing: {
    label: "Check did not run",
    description:
      "No run of the repair gate job is on the pull request's head commit, for example after a merge conflict or a trigger filter.",
  },
  stale: {
    label: "Pull request changed",
    description:
      "The pull request's head is no longer the commit TraceRoot published, so its checks say nothing about the verified change.",
  },
  base_moved: {
    label: "Base moved",
    description:
      "The base the check ran against no longer matches the attempt's pinned recipe and baseline, so its result does not map to the verified result.",
  },
  unavailable: {
    label: "CI status unavailable",
    description:
      "TraceRoot cannot read the check. The GitHub App installation needs Checks read and Actions read, or GitHub did not answer.",
  },
};

export const CI_REQUIRED_WORDING: Record<RepairCiRequired, string> = {
  required: "A repository ruleset requires this job from GitHub Actions.",
  any_source: "A repository ruleset requires a check with this job's name from any source.",
  other_source:
    "A repository ruleset requires this check name from another app, which the repair gate job cannot satisfy.",
  not_required: "No repository ruleset requires this check, so it does not gate merging.",
  unverified_classic:
    "The branch uses classic branch protection, which TraceRoot does not read. Whether the check is required is not verified.",
  unverified_workflows:
    "An organization or enterprise workflows rule applies, so the check's identity cannot be verified.",
  unknown: "TraceRoot could not read the branch's rules.",
};

export const CI_NOTE_WORDING: Record<RepairCiNote, string> = {
  same_named_check_runs_ignored:
    "Other check runs with this job's name are on the head commit. TraceRoot ignores them, but GitHub's name-based merge rule may count them.",
  required_any_source:
    "The ruleset accepts this check name from any source, so another app could satisfy it on GitHub.",
  workflows_rule_present:
    "An organization or enterprise workflows rule also applies to this branch.",
  base_from_pull_request:
    "The runs did not say which base they used, so the pull request's current base was compared.",
  base_moved_unchanged: "The base branch moved, and nothing the attempt pinned changed.",
  base_moved_since_run: "The base branch moved after the check ran.",
  merge_group_not_shown:
    "The workflow also runs in a merge queue. The status shown is the pull request's run, not the merge queue's.",
  other_pull_request_on_branch:
    "Another pull request comes from this branch, and its runs can share this commit, so the status is never shown as green.",
};

export interface CiSummary {
  label: string;
  tone: Tone;
  description: string;
  required: string;
  notes: string[];
}

/**
 * The one place the page decides what a CI status looks like. Green only when the
 * status says `green`; a passed check that is not required, or whose requirement is
 * not verified, says so in amber. Values this build does not know read as unknown.
 */
export function ciSummary(
  status: Pick<RepairCiStatus, "state" | "required" | "green" | "notes" | "detail">,
): CiSummary {
  const knownState = Object.hasOwn(CI_STATE_WORDING, status.state);
  const state = knownState
    ? CI_STATE_WORDING[status.state]
    : {
        label: "Unknown status",
        description: `TraceRoot does not know this status (${status.state}).`,
      };
  const required = Object.hasOwn(CI_REQUIRED_WORDING, status.required)
    ? CI_REQUIRED_WORDING[status.required]
    : `TraceRoot does not know whether the check is required (${status.required}).`;
  const notes = status.notes.map((note) =>
    Object.hasOwn(CI_NOTE_WORDING, note) ? CI_NOTE_WORDING[note] : `Note: ${note}.`,
  );
  let tone: Tone;
  let label = state.label;
  if (status.green === true && status.state === "passed") {
    tone = "success";
    label = "Required check passed";
  } else if (!knownState) {
    tone = "default";
  } else if (status.state === "passed") {
    tone = "warning";
    label = "Check passed, not verified as required";
  } else if (status.state === "failed") {
    tone = "danger";
  } else if (status.state === "pending") {
    tone = "info";
  } else if (status.state === "unavailable") {
    tone = "default";
  } else {
    tone = "warning";
  }
  return { label, tone, description: state.description, required, notes };
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

export type StageStatus = "done" | "running" | "waiting" | "stopped" | "todo";
export interface Stage {
  key: "reproduce" | "verify" | "approve" | "publish";
  label: string;
  status: StageStatus;
}

const STAGE_LABELS: Record<Stage["key"], string> = {
  reproduce: "Reproduce the failure",
  verify: "Make one change and verify it",
  approve: "Member approval",
  publish: "Pull request",
};

/**
 * Each stage's status, from facts the attempt record proves: its state, its
 * verified candidate, its approval and its publication. A stopped attempt marks
 * done only the stages those facts prove, then the stage it stopped at.
 */
export function attemptStages(
  attempt: Pick<RepairAttemptRead, "state" | "verification" | "approvalRecord" | "publication">,
): Stage[] {
  const { state } = attempt;
  const published = state === "published";
  const approved = published || state === "publishing" || attempt.approvalRecord !== null;
  const verified =
    approved ||
    attempt.verification !== null ||
    state === "verified" ||
    state === "awaiting_approval";
  const reproduced = verified || state === "reproduced" || state === "verifying";
  const done: Record<Stage["key"], boolean> = {
    reproduce: reproduced,
    verify: verified,
    approve: approved,
    publish: published,
  };
  const current: Partial<Record<RepairAttemptState, [Stage["key"], StageStatus]>> = {
    pending: ["reproduce", "waiting"],
    reproducing: ["reproduce", "running"],
    reproduced: ["verify", "waiting"],
    verifying: ["verify", "running"],
    verified: ["approve", "waiting"],
    awaiting_approval: ["approve", "waiting"],
    publishing: ["publish", "running"],
  };
  const stopped = ["not_reproduced", "blocked", "interrupted", "expired"].includes(state);
  const firstOpen = (Object.keys(done) as Stage["key"][]).find((key) => !done[key]);
  const active = Object.hasOwn(current, state) ? current[state as RepairAttemptState] : undefined;
  return (Object.keys(STAGE_LABELS) as Stage["key"][]).map((key) => {
    let status: StageStatus = done[key] ? "done" : "todo";
    if (!done[key] && active && active[0] === key) status = active[1];
    if (!done[key] && stopped && key === firstOpen) status = "stopped";
    return { key, label: STAGE_LABELS[key], status };
  });
}

/** How often the page reads the attempt again, by state; false when nothing more will change. */
export function attemptRefetchInterval(state: string | undefined): number | false {
  if (state === undefined) return false;
  if (state === "awaiting_approval") return 30_000;
  if (
    ["pending", "reproducing", "reproduced", "verifying", "verified", "publishing"].includes(state)
  ) {
    return 5_000;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Starting
// ---------------------------------------------------------------------------

/** A start the routes refused, and whether checking again is the way on. */
const START_CONFLICT_WORDING: Record<string, string> = {
  confirmation_stale:
    "The branch moved or the reviewed baseline changed since you checked. Check again and review what it shows.",
  attempt_ended: "The attempt from this start has already ended. Check again to start a new one.",
  original_case_conflict:
    "The attempt from this start already holds a different original case. Check again to start a new one.",
};

export function startErrorWording(error: {
  status: number;
  reason: string | null;
  detail: string | null;
  message: string;
}): { text: string; checkAgain: boolean } {
  if (error.status === 409 && error.reason && Object.hasOwn(START_CONFLICT_WORDING, error.reason)) {
    return { text: START_CONFLICT_WORDING[error.reason], checkAgain: true };
  }
  if (error.status === 409) {
    return {
      text: "This start was already used with other details. Check again.",
      checkAgain: true,
    };
  }
  if (error.status === 422 || error.status === 503 || error.status === 410) {
    return { text: reasonWording(error.reason, error.detail), checkAgain: false };
  }
  if (error.status === 403) {
    return {
      text: "You cannot start repairs here. Members start them while repairs are on for the project.",
      checkAgain: false,
    };
  }
  return { text: error.message, checkAgain: false };
}
