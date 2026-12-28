import { describe, expect, it } from "vitest";
import {
  REPAIR_ATTEMPT_STATES,
  REPAIR_CI_NOTES,
  REPAIR_CI_REQUIRED,
  REPAIR_CI_STATES,
  repairAttemptPagePath,
} from "@traceroot/core/repair-attempts";
import { repairAttemptHref } from "./api";
import {
  APPROVE_CONFLICT_WORDING,
  approveErrorWording,
  attemptRefetchInterval,
  attemptStages,
  blockerWording,
  CI_NOTE_WORDING,
  CI_REQUIRED_WORDING,
  CI_STATE_WORDING,
  ciSummary,
  reasonWording,
  REPAIR_STATE_WORDING,
  startErrorWording,
  stateWording,
} from "./wording";

const facts = (state: string, extra: Record<string, unknown> = {}) =>
  ({ state, verification: null, approvalRecord: null, publication: null, ...extra }) as never;
const statuses = (state: string, extra: Record<string, unknown> = {}) =>
  attemptStages(facts(state, extra)).map((s) => `${s.key}:${s.status}`);

describe("attempt states", () => {
  it("words every state the services define, and nothing else", () => {
    expect(Object.keys(REPAIR_STATE_WORDING).sort()).toEqual([...REPAIR_ATTEMPT_STATES].sort());
  });

  it("calls a state this build does not know unknown, never a success", () => {
    expect(stateWording("rolled_back")).toMatchObject({ label: "Unknown state", tone: "default" });
    expect(stateWording("rolled_back").description).toContain("rolled_back");
    expect(stateWording("toString").label).toBe("Unknown state");
  });

  it("uses the success tone for a published attempt only", () => {
    const success = REPAIR_ATTEMPT_STATES.filter((s) => REPAIR_STATE_WORDING[s].tone === "success");
    expect(success).toEqual(["published"]);
  });
});

describe("progress", () => {
  it("follows a running attempt stage by stage", () => {
    expect(statuses("pending")).toEqual([
      "reproduce:waiting",
      "verify:todo",
      "approve:todo",
      "publish:todo",
    ]);
    expect(statuses("reproducing")[0]).toBe("reproduce:running");
    expect(statuses("reproduced").slice(0, 2)).toEqual(["reproduce:done", "verify:waiting"]);
    expect(statuses("verifying").slice(0, 2)).toEqual(["reproduce:done", "verify:running"]);
    expect(statuses("awaiting_approval", { verification: {} })).toEqual([
      "reproduce:done",
      "verify:done",
      "approve:waiting",
      "publish:todo",
    ]);
    expect(statuses("publishing", { approvalRecord: {} }).slice(2)).toEqual([
      "approve:done",
      "publish:running",
    ]);
    expect(statuses("published")).toEqual([
      "reproduce:done",
      "verify:done",
      "approve:done",
      "publish:done",
    ]);
  });

  it("marks no stage done for a stopped attempt that proves nothing, only where it stopped", () => {
    for (const state of ["blocked", "interrupted", "expired"]) {
      expect(statuses(state)).toEqual([
        "reproduce:stopped",
        "verify:todo",
        "approve:todo",
        "publish:todo",
      ]);
    }
    // The original case passed at the base: there was nothing to reproduce.
    expect(statuses("not_reproduced")[0]).toBe("reproduce:stopped");
  });

  it("marks done what a stopped attempt's record proves: an approval proves the stages before it", () => {
    expect(statuses("blocked", { approvalRecord: {} })).toEqual([
      "reproduce:done",
      "verify:done",
      "approve:done",
      "publish:stopped",
    ]);
  });

  it("shows nothing as running or done for an unknown state", () => {
    expect(statuses("rolled_back")).toEqual([
      "reproduce:todo",
      "verify:todo",
      "approve:todo",
      "publish:todo",
    ]);
  });

  it("reads the attempt again while it can change, and stops once it cannot", () => {
    for (const state of [
      "pending",
      "reproducing",
      "reproduced",
      "verifying",
      "verified",
      "publishing",
    ]) {
      expect(attemptRefetchInterval(state)).toBe(5_000);
    }
    expect(attemptRefetchInterval("awaiting_approval")).toBe(30_000);
    for (const state of ["published", "blocked", "interrupted", "expired", "not_reproduced", "x"]) {
      expect(attemptRefetchInterval(state)).toBe(false);
    }
    expect(attemptRefetchInterval(undefined)).toBe(false);
  });
});

describe("reasons and blockers", () => {
  it("words a known reason, keeps an unknown code visible, and never invents one", () => {
    expect(reasonWording("cancelled")).toBe("A member cancelled the attempt.");
    expect(reasonWording("gate_unreleased")).toContain("No TraceRoot CLI release");
    expect(reasonWording("egress_unrestricted")).toContain("can reach GitHub");
    expect(reasonWording("something_new")).toBe("Stopped with reason something_new.");
    expect(reasonWording(null)).toBe("No reason was recorded.");
    expect(reasonWording("unsupported", "No .traceroot/repair.json")).toBe(
      "The repository does not have a supported repair recipe. No .traceroot/repair.json",
    );
    expect(reasonWording("constructor")).toBe("Stopped with reason constructor.");
  });

  // Every reason code the worker, the agent service and the shared repair rules
  // write when they stop an attempt or block a start (collected from their sources).
  const SERVICE_STOP_REASONS = `
    agent_answer_invalid agent_answer_mismatch agent_blocked agent_error agent_refused
    agent_stopped agent_unavailable agent_unreachable agent_unsupported approval_revoked
    approval_stale base_not_on_branch baseline_dataset_mismatch baseline_history_missing
    baseline_not_comparable baseline_not_passing baseline_pair_mismatch baseline_unreadable
    branch_is_base branch_mismatch cancelled candidate_base_mismatch candidate_base_moved
    candidate_error candidate_invalid candidate_rejected candidate_rules candidate_unstable
    capture_failed case_errored case_mismatch case_missing cases_missing cases_unreadable
    check_name_not_unique commit_mismatch controller_error controller_limit
    controller_unavailable dataset_invalid dataset_missing deadline dispatch_expired
    egress_unrestricted evidence_expired evidence_missing evidence_unavailable
    export_attributes fetch_failed gate_baseline_missing gate_cases_mismatch
    gate_cases_unreadable gate_exit_unknown gate_harness_failed gate_inconsistent
    gate_interrupted gate_refused gate_regressed gate_run_incomplete gate_run_missing
    gate_unreleased gate_usage github_unavailable harness_changed harness_error
    harness_not_allowlisted harness_timeout healthy_case_failed image_unavailable
    input_unsupported install_failed install_mismatch lease_expired lease_lost
    lockfile_unsupported no_verified_candidate not_ready not_reproduced not_verifying
    npm_major_mismatch original_case_failed original_case_invalid original_case_missing
    original_case_passed other_workflow_unreadable payloads_incomplete
    permissions_not_granted pins_changed preflight_failed private_dependency proof_mismatch
    proof_missing publication_expired publication_unreadable pull_request_mismatch
    recipe_declares_env recipe_entry_missing recipe_invalid recipe_source_root_missing
    repairs_disabled repository_changed repository_too_large reproduction_missing
    reproduction_setup_missing run_incomplete run_inconsistent run_missing run_not_final
    run_not_full run_unsupported score_not_boolean scorer_error scorer_missing
    scorer_version_mismatch seal_mismatch task_error timeout too_large toolchain_changed
    toolchain_pin_mismatch toolchain_unavailable trace_expired transfer_failed tree_mismatch
    unexpected_cases unexpected_scorer unsafe_entry unsupported unsupported_input_version
    workflow_base_ref workflow_baseline_not_from_base workflow_check_name_invalid
    workflow_checkout_credentials workflow_checkout_layout workflow_disabled
    workflow_empty_base workflow_gate_command workflow_gate_conditional workflow_gate_env
    workflow_gate_job workflow_gate_matrix workflow_gate_reusable workflow_gate_shell
    workflow_gate_steps workflow_id_unavailable workflow_missing workflow_node_version
    workflow_npm_ci workflow_npm_upgrade workflow_permissions workflow_trigger_filter
    workflow_triggers workflow_unreadable workflow_wiring workflow_working_directory
    wrong_base wrong_case wrong_installation wrong_repository
  `
    .trim()
    .split(/\s+/);

  it("words every stop reason the services write", () => {
    const unworded = SERVICE_STOP_REASONS.filter((code) =>
      reasonWording(code).startsWith("Stopped with reason"),
    );
    expect(unworded).toEqual([]);
  });

  it("words every readiness blocker", () => {
    expect(blockerWording("missing_evidence:gate_run")).toBe(
      "Proof file gate_run is not retained.",
    );
    expect(blockerWording("expired_evidence:candidate_diff")).toBe(
      "Proof file candidate_diff has expired.",
    );
    for (const b of [
      "unknown_state",
      "not_awaiting_approval",
      "unsupported_input_version",
      "evidence_expired",
      "no_verified_candidate",
    ]) {
      expect(blockerWording(b)).not.toContain("Not ready (");
    }
    expect(blockerWording("new_blocker")).toBe("Not ready (new_blocker).");
  });

  it("words every approval refusal by its reason", () => {
    expect(Object.keys(APPROVE_CONFLICT_WORDING).sort()).toEqual(
      ["already_approved", "not_awaiting_approval", "not_ready", "proof_changed", "stale"].sort(),
    );
    const err = (status: number, reason: string | null, blockers: string[] = []) => ({
      status,
      reason,
      blockers,
      message: "x",
    });
    for (const reason of Object.keys(APPROVE_CONFLICT_WORDING)) {
      expect(approveErrorWording(err(409, reason))).toBe(
        APPROVE_CONFLICT_WORDING[reason as keyof typeof APPROVE_CONFLICT_WORDING],
      );
    }
    expect(approveErrorWording(err(409, "not_ready", ["evidence_expired"]))).toBe(
      "This attempt cannot be approved yet. The attempt's evidence has expired.",
    );
    expect(approveErrorWording(err(503, "agent_unsupported"))).toContain("cannot publish");
    expect(approveErrorWording(err(403, null))).toContain("cannot approve");
    expect(approveErrorWording(err(404, null))).toContain("no longer exists");
    expect(approveErrorWording(err(400, null))).toBe("The approval failed: x");
  });
});

describe("CI status", () => {
  it("words every state, requirement and note the services define", () => {
    expect(Object.keys(CI_STATE_WORDING).sort()).toEqual([...REPAIR_CI_STATES].sort());
    expect(Object.keys(CI_REQUIRED_WORDING).sort()).toEqual([...REPAIR_CI_REQUIRED].sort());
    expect(Object.keys(CI_NOTE_WORDING).sort()).toEqual([...REPAIR_CI_NOTES].sort());
  });

  const base = { state: "passed", required: "required", green: true, notes: [], detail: "" };

  it("is green only when the status says green", () => {
    expect(ciSummary(base as never)).toMatchObject({
      tone: "success",
      label: "Required check passed",
    });
    for (const required of REPAIR_CI_REQUIRED) {
      const summary = ciSummary({ ...base, green: false, required } as never);
      expect(summary.tone).toBe("warning");
      expect(summary.label).toBe("Check passed, not verified as required");
    }
  });

  it("never shows a state other than passed as green, even if green is set", () => {
    for (const state of REPAIR_CI_STATES.filter((s) => s !== "passed")) {
      const summary = ciSummary({ ...base, state } as never);
      expect(summary.tone).not.toBe("success");
      expect(summary.label).toBe(CI_STATE_WORDING[state].label);
    }
    expect(ciSummary({ ...base, state: "failed", green: false } as never).tone).toBe("danger");
    expect(ciSummary({ ...base, state: "unavailable", green: false } as never).label).toBe(
      "CI status unavailable",
    );
  });

  it("calls a state, requirement or note it does not know unknown, never passing", () => {
    const summary = ciSummary({
      ...base,
      state: "skipped_by_policy",
      required: "maybe",
      notes: ["brand_new"],
    } as never);
    expect(summary).toMatchObject({ label: "Unknown status", tone: "default" });
    expect(summary.required).toContain("maybe");
    expect(summary.notes).toEqual(["Note: brand_new."]);
  });

  it("words each note in order", () => {
    const summary = ciSummary({ ...base, notes: [...REPAIR_CI_NOTES] } as never);
    expect(summary.notes).toEqual(REPAIR_CI_NOTES.map((n) => CI_NOTE_WORDING[n]));
  });
});

describe("the attempt's page", () => {
  it("links to the same page the services name", () => {
    expect(repairAttemptHref("proj-1", "att_1")).toBe(repairAttemptPagePath("proj-1", "att_1"));
  });
});

describe("start refusals", () => {
  const err = (status: number, reason: string | null, detail: string | null = null) => ({
    status,
    reason,
    detail,
    message: "Signal not found",
  });

  it("asks to check again after a conflict, by its reason", () => {
    for (const reason of ["confirmation_stale", "attempt_ended", "original_case_conflict"]) {
      const answer = startErrorWording(err(409, reason));
      expect(answer.checkAgain).toBe(true);
      expect(answer.text).toContain("Check again");
    }
    expect(startErrorWording(err(409, null))).toEqual({
      text: "This start was already used with other details. Check again.",
      checkAgain: true,
    });
  });

  it("words a blocked start check, an agent outage and an expired trace by their reasons", () => {
    expect(startErrorWording(err(422, "unsupported", "No recipe")).text).toBe(
      "The repository does not have a supported repair recipe. No recipe",
    );
    expect(startErrorWording(err(503, "agent_unsupported")).text).toContain(
      "does not support repairs",
    );
    expect(startErrorWording(err(410, "trace_expired")).text).toContain("expired");
    expect(startErrorWording(err(403, null)).text).toContain("cannot start repairs");
    expect(startErrorWording(err(404, null))).toEqual({
      text: "Signal not found",
      checkAgain: false,
    });
  });
});
