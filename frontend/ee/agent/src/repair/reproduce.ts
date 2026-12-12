/**
 * Reproduction: run an attempt's supplied original case once, at the pinned base,
 * before anything can edit the code.
 *
 * The caller (the agent's reproduce route) has already checked that the worker
 * holds the attempt's lease. The deadline or a cancel ends every step up to the end
 * of the harness run at once; retaining what a finished run produced is not cut
 * short. In order:
 *   1. re-check the start at the pinned base; the pins must equal the attempt's,
 *      so a host whose allowlist, toolchain or sandbox image changed never runs it;
 *   2. retain a copy of the reviewed baseline pair;
 *   3. read the original case from retained evidence, by its pinned digest;
 *   4. prepare the attempt runtime (pinned source, no `.git`, recipe files removed,
 *      `npm ci` from the base lockfile) and run the TraceRoot harness on the host in
 *      bridge mode over that one case, with no `--upload`;
 *   5. retain the run JSON, cases JSONL and raw CLI output, whatever happened;
 *   6. read the verdict from those files only (see the proof reader in core).
 * The sandbox is destroyed before this returns; the retained evidence is not.
 * Nothing here creates an edit tool: editing exists only after `reproduced`.
 */
import {
  checkMatchesInput,
  evaluateReproductionProof,
  parseOriginalCaseJsonl,
  readRepairEvidence,
  RepairEvidenceError,
  writeRepairEvidence,
  type RepairAttemptInputV1,
  type RepairEvidenceKind,
  type RepairEvidenceRef,
  type ReproductionOutcome,
} from "@traceroot/core/repair-attempts";
import { TOOLCHAIN_LOCKFILE_SHA256 } from "./harness-allowlist.js";
import type { HostHarnessRun } from "./host-runner.js";
import {
  withRepairRuntime,
  type RepairRuntimeDeps,
  type RepairRuntimeReceipts,
} from "./runtime.js";
import { checkRepairStart, type StartCheckDeps } from "./start-check.js";

/** Where a reproduction retains its evidence: the host's repair evidence store. */
export interface EvidenceStore {
  write(params: {
    kind: RepairEvidenceKind;
    body: Uint8Array;
    exitCode?: number | null;
    signal?: AbortSignal;
  }): Promise<RepairEvidenceRef>;
  /** The object's bytes, only if they still hash to `sha256`; 404 is `RepairEvidenceError`. */
  read(params: {
    kind: RepairEvidenceKind;
    sha256: string;
    signal?: AbortSignal;
  }): Promise<Uint8Array>;
}

/** The backend's repair evidence routes, through the core client (internal secret, digests checked). */
export function backendEvidenceStore(projectId: string, attemptId: string): EvidenceStore {
  return {
    async write({ kind, body, exitCode, signal }) {
      const result = await writeRepairEvidence(
        { projectId, attemptId, kind, body, exitCode },
        { signal },
      );
      return { sha256: result.sha256, sizeBytes: result.size_bytes };
    },
    async read({ kind, sha256, signal }) {
      return (await readRepairEvidence({ projectId, attemptId, kind, sha256 }, { signal })).bytes;
    },
  };
}

export interface ReproduceDeps {
  check: StartCheckDeps;
  runtime: RepairRuntimeDeps;
  evidence: EvidenceStore;
  /** Bound for the harness run itself; the attempt deadline still applies. */
  harnessTimeoutMs?: number;
}

export interface ReproduceResult {
  outcome: ReproductionOutcome;
  reason: string | null;
  detail: string;
  evidence: {
    reproduction_run: RepairEvidenceRef | null;
    reproduction_cases: RepairEvidenceRef | null;
    reproduction_output: RepairEvidenceRef | null;
  };
}

const NO_EVIDENCE: ReproduceResult["evidence"] = {
  reproduction_run: null,
  reproduction_cases: null,
  reproduction_output: null,
};

function blocked(
  reason: string,
  detail: string,
  evidence: ReproduceResult["evidence"] = NO_EVIDENCE,
): ReproduceResult {
  return { outcome: "blocked", reason, detail, evidence };
}

const json = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);

export async function reproduceRepairAttempt(
  attempt: { projectId: string; attemptId: string; input: RepairAttemptInputV1 },
  deps: ReproduceDeps,
  options: { deadlineMs: number; signal?: AbortSignal },
): Promise<ReproduceResult> {
  const { input } = attempt;
  const { repository } = input;
  const deadlineAt = Date.now() + options.deadlineMs;
  const deadline = AbortSignal.timeout(options.deadlineMs);
  const stop = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const stopped = (): ReproduceResult | null =>
    options.signal?.aborted
      ? blocked("cancelled", "The reproduction was stopped")
      : deadline.aborted
        ? blocked("deadline", "The reproduction did not finish in time")
        : null;

  // 1. The pins at the base, again.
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

  // 2. The baseline copy.
  const storageFailed = (error: unknown) =>
    stopped() ??
    blocked("evidence_unavailable", `Repair evidence storage failed: ${(error as Error).message}`);
  const { run: baselineRun, cases: baselineCases } = check.baselineFiles;
  try {
    await deps.evidence.write({ kind: "baseline_run", body: baselineRun, signal: stop });
    await deps.evidence.write({ kind: "baseline_cases", body: baselineCases, signal: stop });
  } catch (error) {
    return storageFailed(error);
  }

  // 3. The supplied case, by its digest.
  let caseBytes: Uint8Array;
  try {
    caseBytes = await deps.evidence.read({
      kind: "original_case",
      sha256: input.originalAssertion.casesSha256,
      signal: stop,
    });
  } catch (error) {
    if (error instanceof RepairEvidenceError && (error.status === 404 || error.status === 409)) {
      return blocked(
        "original_case_missing",
        "The supplied original case is not retained with its pinned digest",
      );
    }
    return storageFailed(error);
  }
  const originalCase = parseOriginalCaseJsonl(caseBytes);
  if (!originalCase || originalCase.id !== input.originalAssertion.caseId) {
    return blocked("original_case_invalid", "The retained original case is not the pinned case");
  }

  // 4. The runtime and the harness, over the one case.
  let setup: RepairRuntimeReceipts | null = null;
  let outcome;
  try {
    outcome = await withRepairRuntime(
      {
        projectId: attempt.projectId,
        attemptId: attempt.attemptId,
        kind: "reproduction",
        repository: { owner: repository.owner, name: repository.name, id: repository.repositoryId },
        baseSha: repository.baseSha,
        // What is left of the reproduction's deadline after the re-check.
        deadlineMs: Math.max(1, deadlineAt - Date.now()),
      },
      deps.runtime,
      (runtime, receipts, signal) => {
        setup = receipts;
        return runtime.runHarness({
          casesJsonl: Buffer.from(caseBytes),
          timeoutMs: Math.max(
            1,
            Math.min(deps.harnessTimeoutMs ?? options.deadlineMs, deadlineAt - Date.now()),
          ),
          signal,
        });
      },
      options.signal,
    );
  } catch (error) {
    await deps.evidence
      .write({
        kind: "setup_output",
        body: json({ status: "error", detail: (error as Error).message, receipts: setup }),
      })
      .catch(() => undefined);
    return blocked("harness_error", `The harness could not run: ${(error as Error).message}`);
  }
  if (outcome.status === "blocked") {
    await deps.evidence
      .write({
        kind: "setup_output",
        body: json({
          status: "blocked",
          reason: outcome.reason,
          detail: outcome.detail,
          receipts: setup,
        }),
      })
      .catch(() => undefined);
    return blocked(outcome.reason, outcome.detail);
  }

  // 5. Retain everything the run produced, before judging it.
  const run: HostHarnessRun = outcome.value;
  const evidence: ReproduceResult["evidence"] = { ...NO_EVIDENCE };
  try {
    await deps.evidence.write({
      kind: "setup_output",
      body: json({ status: "ready", receipts: outcome.receipts }),
    });
    evidence.reproduction_output = await deps.evidence.write({
      kind: "reproduction_output",
      body: run.cliJson,
      exitCode: run.exitCode,
    });
    if (run.runJson) {
      evidence.reproduction_run = await deps.evidence.write({
        kind: "reproduction_run",
        body: run.runJson,
      });
    }
    if (run.casesJsonl) {
      evidence.reproduction_cases = await deps.evidence.write({
        kind: "reproduction_cases",
        body: run.casesJsonl,
      });
    }
  } catch (error) {
    return blocked(
      "evidence_unavailable",
      `Repair evidence storage failed: ${(error as Error).message}`,
      evidence,
    );
  }

  // 6. The verdict, from the retained files only. An exit code is never proof.
  if (run.cancelled) return blocked("cancelled", "The reproduction was stopped", evidence);
  if (run.timedOut)
    return blocked("harness_timeout", "The harness did not finish in time", evidence);
  if (run.exitCode !== 0) {
    return blocked(
      "harness_error",
      `The TraceRoot CLI exited with ${run.exitCode === null ? `signal ${run.signal}` : run.exitCode}`,
      evidence,
    );
  }
  if (run.harness.sha256 !== input.recipe.harness.sha256) {
    return blocked(
      "harness_changed",
      "The host ran a harness other than the pinned version",
      evidence,
    );
  }
  if (run.inputCasesSha256 !== input.originalAssertion.casesSha256) {
    return blocked(
      "case_mismatch",
      "The host ran cases other than the supplied original case",
      evidence,
    );
  }
  const versions = run.toolchain.versions;
  if (
    versions["traceroot-cli"] !== input.recipe.toolchain.cli ||
    versions["@traceroot-ai/traceroot"] !== input.recipe.toolchain.sdk ||
    versions.tsx !== input.recipe.toolchain.tsx ||
    run.toolchain.lockfileSha256 !== TOOLCHAIN_LOCKFILE_SHA256
  ) {
    return blocked(
      "toolchain_changed",
      "The host toolchain is not the pinned CLI, SDK and tsx, installed from the pinned lockfile",
      evidence,
    );
  }
  const proof = evaluateReproductionProof({
    runJson: run.runJson,
    casesJsonl: run.casesJsonl,
    originalCase,
    harnessVersion: input.recipe.harness.version,
  });
  return { outcome: proof.outcome, reason: proof.reason, detail: proof.detail, evidence };
}
