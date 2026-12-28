/**
 * One bounded candidate for a reproduced attempt, made in a fresh attempt
 * sandbox and retained as evidence.
 *
 * The caller holds the attempt in `verifying`, which only a claim from
 * `reproduced` enters, and passes an authority check that re-reads that hold.
 * In order, each step blocking the attempt when it fails:
 *   1. the attempt is `verifying`, and the retained reproduction, read by its
 *      digests, still proves the original case fails at the base;
 *   2. the host has a gate-capable toolchain pinned, since the verification
 *      that must follow could not pass without one;
 *   3. the sandbox's egress excludes GitHub, or the repository is one of the
 *      deployment's synthetic fixtures (see egress.ts);
 *   4. the controller's model resolves and has a key;
 *   5. the start is re-checked at the pinned base; the pins must be the attempt's;
 *   6. a `candidate` runtime is prepared (pinned source, `npm ci`), the working
 *      tree is listed, the controller runs, and the candidate is captured by
 *      digest and checked against the change rules (capture.ts);
 *   7. the controller transcript, the manifest and the diff are retained.
 * Steps 1-5 run before any sandbox exists or any model is called. The sandbox
 * is destroyed before this returns.
 */
import {
  checkMatchesInput,
  evaluateReproductionProof,
  parseOriginalCaseJsonl,
  RepairEvidenceError,
  repairInputSha256,
  type CandidateProblem,
  type RepairAttemptInputV1,
  type RepairCandidateManifest,
  type RepairEvidenceRef,
} from "@traceroot/core/repair-attempts";
import { sandboxProvider } from "../executors/index.js";
import { captureCandidate, CaptureError, listWorkTree, type CaptureResult } from "./capture.js";
import {
  controllerModelProblem,
  runCandidateController,
  systemControllerModel,
  type ControllerLimits,
  type ControllerModel,
  type ControllerResult,
} from "./controller.js";
import { candidateEgressProblem } from "./egress.js";
import { GATE_CAPABLE_TOOLCHAIN, gateCapability, TOOLCHAIN_PINS } from "./harness-allowlist.js";
import type { EvidenceStore } from "./reproduce.js";
import { withRepairRuntime, type RepairRuntimeDeps } from "./runtime.js";
import { checkRepairStart, type StartCheckDeps } from "./start-check.js";

export interface CreateCandidateDeps {
  check: StartCheckDeps;
  runtime: RepairRuntimeDeps;
  evidence: EvidenceStore;
  /** The controller's model; the system model when unset. Tests pass a scripted one. */
  model?: ControllerModel;
  controllerLimits?: Partial<ControllerLimits>;
  /** The strict gate's pin point; tests pass one, production uses GATE_CAPABLE_TOOLCHAIN. */
  gate?: Readonly<{ cli: string; sdk: string }> | null;
}

export interface CandidateAttempt {
  projectId: string;
  attemptId: string;
  /** The attempt's state as the caller read it under its lease. */
  state: string;
  input: RepairAttemptInputV1;
  /** Digests of the retained reproduction run files, from the attempt's receipts. */
  reproduction: { runSha256: string; casesSha256: string };
}

export type CandidateAuthority = () => Promise<"lease_lost" | "cancelled" | null>;

export interface CandidateEvidence {
  controller_transcript: RepairEvidenceRef | null;
  candidate_manifest: RepairEvidenceRef | null;
  candidate_diff: RepairEvidenceRef | null;
}

export type CandidateResult =
  | {
      outcome: "candidate";
      manifest: RepairCandidateManifest;
      evidence: CandidateEvidence & {
        candidate_manifest: RepairEvidenceRef;
        candidate_diff: RepairEvidenceRef;
      };
    }
  | {
      outcome: "blocked";
      reason: string;
      detail: string;
      problems?: CandidateProblem[];
      evidence: CandidateEvidence;
    };

const NO_EVIDENCE: CandidateEvidence = {
  controller_transcript: null,
  candidate_manifest: null,
  candidate_diff: null,
};

function blocked(
  reason: string,
  detail: string,
  evidence: CandidateEvidence = NO_EVIDENCE,
  problems?: CandidateProblem[],
): CandidateResult {
  return { outcome: "blocked", reason, detail, evidence, ...(problems ? { problems } : {}) };
}

/** The adapter output the reproduction recorded for the case, or undefined. */
function observedOutput(casesJsonl: Uint8Array): unknown {
  try {
    const line = new TextDecoder().decode(casesJsonl).trim().split("\n")[0];
    return (JSON.parse(line) as { output?: unknown }).output;
  } catch {
    return undefined;
  }
}

export async function createRepairCandidate(
  attempt: CandidateAttempt,
  deps: CreateCandidateDeps,
  options: { deadlineMs: number; signal?: AbortSignal; authority: CandidateAuthority },
): Promise<CandidateResult> {
  const { input } = attempt;
  const { repository } = input;
  const env = deps.runtime.env ?? process.env;
  const deadlineAt = Date.now() + options.deadlineMs;
  const deadline = AbortSignal.timeout(options.deadlineMs);
  const stop = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const stopped = (): CandidateResult | null =>
    options.signal?.aborted
      ? blocked("cancelled", "The candidate was stopped")
      : deadline.aborted
        ? blocked("deadline", "The candidate did not finish in time")
        : null;

  // 1. Only a reproduced attempt, held in verifying, gets a candidate.
  if (attempt.state !== "verifying") {
    return blocked(
      "not_verifying",
      `A candidate is made only for an attempt claimed from reproduced; this one is ${attempt.state}`,
    );
  }
  let originalCase;
  let reproduction: { run: Uint8Array; cases: Uint8Array };
  try {
    const caseBytes = await deps.evidence.read({
      kind: "original_case",
      sha256: input.originalAssertion.casesSha256,
      signal: stop,
    });
    originalCase = parseOriginalCaseJsonl(caseBytes);
    reproduction = {
      run: await deps.evidence.read({
        kind: "reproduction_run",
        sha256: attempt.reproduction.runSha256,
        signal: stop,
      }),
      cases: await deps.evidence.read({
        kind: "reproduction_cases",
        sha256: attempt.reproduction.casesSha256,
        signal: stop,
      }),
    };
  } catch (error) {
    if (error instanceof RepairEvidenceError && (error.status === 404 || error.status === 409)) {
      return blocked(
        "reproduction_missing",
        "The original case or the reproduction is not retained with its pinned digest",
      );
    }
    return (
      stopped() ??
      blocked("evidence_unavailable", `Repair evidence storage failed: ${(error as Error).message}`)
    );
  }
  if (!originalCase || originalCase.id !== input.originalAssertion.caseId) {
    return blocked("original_case_invalid", "The retained original case is not the pinned case");
  }
  const proof = evaluateReproductionProof({
    runJson: reproduction.run,
    casesJsonl: reproduction.cases,
    originalCase,
    harnessVersion: input.recipe.harness.version,
  });
  if (proof.outcome !== "reproduced") {
    return blocked(
      "not_reproduced",
      `The retained reproduction does not show the original case failing: ${proof.detail}`,
    );
  }

  // 2-4. What must hold before any sandbox or model call.
  const gate = gateCapability(
    TOOLCHAIN_PINS,
    deps.gate === undefined ? GATE_CAPABLE_TOOLCHAIN : deps.gate,
  );
  if (!gate.ok) return blocked(gate.reason, gate.detail);
  const egress = candidateEgressProblem({
    provider: sandboxProvider(env),
    network: deps.runtime.profile?.network ?? "open",
    repositoryId: repository.repositoryId,
    env,
  });
  if (egress) return blocked(egress.reason, egress.detail);
  const pickModel = () => deps.model ?? systemControllerModel(env);
  const unavailable = await controllerModelProblem(pickModel);
  if (unavailable) return blocked("controller_unavailable", unavailable);
  const lost = await options.authority();
  if (lost) return blocked(lost, "The attempt's lease is no longer held");

  // 5. The pins at the base, again.
  const check = await checkRepairStart(
    {
      repository: { owner: repository.owner, name: repository.name, baseRef: repository.baseRef },
      baseSha: repository.baseSha,
      expect: { installationId: repository.installationId, repositoryId: repository.repositoryId },
    },
    { ...deps.check, signal: stop },
  );
  const stoppedEarly = stopped();
  if (stoppedEarly) return stoppedEarly;
  if (check.status === "blocked") return blocked(check.reason, check.detail);
  if (!checkMatchesInput(check, input)) {
    return blocked(
      "pins_changed",
      "The base commit no longer checks out to the attempt's pins; the host's allowlist, toolchain or sandbox image changed",
    );
  }

  // 6. The sandbox, the controller and the capture.
  const evidence: CandidateEvidence = { ...NO_EVIDENCE };
  const brief = {
    sourceRoots: input.recipe.sourceRoots,
    entry: input.recipe.entry,
    originalCase,
    observedOutput: observedOutput(reproduction.cases),
  };
  type Made = { controller: ControllerResult; capture?: CaptureResult | CaptureError };
  let outcome;
  try {
    outcome = await withRepairRuntime<Made>(
      {
        projectId: attempt.projectId,
        attemptId: attempt.attemptId,
        kind: "candidate",
        repository: { owner: repository.owner, name: repository.name, id: repository.repositoryId },
        baseSha: repository.baseSha,
        deadlineMs: Math.max(1, deadlineAt - Date.now()),
      },
      deps.runtime,
      async (runtime, _receipts, signal) => {
        const base = runtime.candidateBase;
        if (!base) throw new Error("A candidate runtime has no candidate base");
        const before = await listWorkTree(runtime.executor, runtime.workdir, runtime.scratchDir);
        const controller = await runCandidateController({
          executor: runtime.executor,
          workdir: runtime.workdir,
          brief,
          authority: options.authority,
          signal,
          deadlineAt,
          limits: deps.controllerLimits,
          model: pickModel(),
          env,
        });
        if (controller.transcript.length > 0) {
          evidence.controller_transcript = await deps.evidence.write({
            kind: "controller_transcript",
            body: controller.transcript,
          });
        }
        if (controller.status === "stopped") return { controller };
        // The lease must still be held for the capture to count.
        const stillHeld = await options.authority();
        if (stillHeld) {
          return {
            controller: {
              ...controller,
              status: "stopped",
              reason: stillHeld,
              detail: "The attempt's lease was lost before the candidate was captured",
            },
          };
        }
        try {
          const capture = await captureCandidate({
            executor: runtime.executor,
            workdir: runtime.workdir,
            before,
            rules: base.rules,
            base,
            inputSha256: repairInputSha256(input),
            scratchDir: runtime.scratchDir,
          });
          return { controller, capture };
        } catch (error) {
          if (error instanceof CaptureError) return { controller, capture: error };
          throw error;
        }
      },
      options.signal,
    );
  } catch (error) {
    if (error instanceof RepairEvidenceError) {
      return blocked(
        "evidence_unavailable",
        `Repair evidence storage failed: ${error.message}`,
        evidence,
      );
    }
    return blocked(
      "candidate_error",
      `The candidate could not be made: ${(error as Error).message}`,
      evidence,
    );
  }
  if (outcome.status === "blocked") return blocked(outcome.reason, outcome.detail, evidence);
  const { controller, capture } = outcome.value;
  if (controller.status === "stopped") {
    return blocked(controller.reason, controller.detail, evidence);
  }
  if (!capture) return blocked("candidate_error", "The candidate was not captured", evidence);
  if (capture instanceof CaptureError) return blocked(capture.reason, capture.message, evidence);
  if (capture.status === "rejected") {
    const first = capture.problems[0];
    return blocked(
      "candidate_rejected",
      `The candidate breaks the change rules: ${first.path ? `${first.path}: ` : ""}${first.detail}`,
      evidence,
      capture.problems,
    );
  }

  // 7. Retain the candidate.
  try {
    const manifestRef = await deps.evidence.write({
      kind: "candidate_manifest",
      body: capture.manifestBytes,
    });
    evidence.candidate_manifest = manifestRef;
    const diffRef = await deps.evidence.write({
      kind: "candidate_diff",
      body: new TextEncoder().encode(capture.diff),
    });
    evidence.candidate_diff = diffRef;
    return {
      outcome: "candidate",
      manifest: capture.manifest,
      evidence: { ...evidence, candidate_manifest: manifestRef, candidate_diff: diffRef },
    };
  } catch (error) {
    return blocked(
      "evidence_unavailable",
      `Repair evidence storage failed: ${(error as Error).message}`,
      evidence,
    );
  }
}
