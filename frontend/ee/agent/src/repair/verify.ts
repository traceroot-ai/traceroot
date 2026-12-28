/**
 * Fresh verification of a retained candidate, in a new sandbox.
 *
 * Nothing comes from the sandbox the candidate was made in, which may be gone:
 * the verifier starts from the pinned base and the retained manifest, read back
 * by its digest, applies the candidate on the host and uploads the result. Then:
 *   1. `npm ci` from the base's lockfile, its receipt compared with the
 *      reproduction's (lockfile, Node, npm, arch, arguments, script policy and
 *      every installed package's registry digest); script output is a note only;
 *   2. the original case alone, through the pinned harness: its score must be the
 *      JSON boolean `true` in the run files;
 *   3. the healthy dataset through the pinned harness with `--gate --baseline`,
 *      the retained reviewed pair written as `<name>.json` and
 *      `<name>.cases.jsonl`: the CLI must exit 0 with outcome `ok`, and its saved
 *      run must be exactly the baseline's cases, each passing, and exactly the
 *      healthy dataset's;
 *   4. every output and run file is retained before it is judged, and the
 *      verified candidate is sealed over the base, the input, the manifest, the
 *      receipts and both verdicts.
 * The worker judges both verdicts again from the retained bytes.
 */
import {
  checkMatchesInput,
  judgeRepairVerification,
  parseCandidateManifest,
  parseOriginalCaseJsonl,
  RepairEvidenceError,
  repairInputSha256,
  repairVerificationSeal,
  type RepairAttemptInputV1,
  type RepairEvidenceRef,
  type RepairSealedEvidenceKind,
} from "@traceroot/core/repair-attempts";
import { sandboxProvider } from "../executors/index.js";
import { checkBaselinePair } from "./baseline-check.js";
import { candidateEgressProblem } from "./egress.js";
import {
  GATE_CAPABLE_TOOLCHAIN,
  gateCapability,
  TOOLCHAIN_LOCKFILE_SHA256,
  TOOLCHAIN_PINS,
} from "./harness-allowlist.js";
import type { HostHarnessRun } from "./host-runner.js";
import { compareInstallReceipts, type InstallReceipt } from "./install.js";
import { manifestDigest, sha256Hex, type ManifestItem } from "./manifest.js";
import type { EvidenceStore } from "./reproduce.js";
import {
  candidateBaseOf,
  withRepairRuntime,
  type RepairRuntimeDeps,
  type TreeOverlay,
} from "./runtime.js";
import type { SourceTree } from "./source.js";
import { checkRepairStart, type StartCheckDeps } from "./start-check.js";
import type { PackEntry } from "./tar.js";

export interface VerifyDeps {
  check: StartCheckDeps;
  runtime: RepairRuntimeDeps;
  evidence: EvidenceStore;
  /** The strict gate's pin point; tests pass one, production uses GATE_CAPABLE_TOOLCHAIN. */
  gate?: Readonly<{ cli: string; sdk: string }> | null;
  /** Bound for each harness run; the attempt deadline still applies. */
  harnessTimeoutMs?: number;
}

export interface VerifyAttempt {
  projectId: string;
  attemptId: string;
  /** The attempt's state as the caller read it under its lease. */
  state: string;
  input: RepairAttemptInputV1;
  /** The retained candidate manifest. */
  manifest: RepairEvidenceRef;
  /** The reproduction's retained setup output, whose install receipt this one must equal. */
  reproductionSetupSha256: string | null;
}

export type VerificationEvidence = Record<
  Exclude<RepairSealedEvidenceKind, "candidate_manifest">,
  (RepairEvidenceRef & { exitCode: number | null }) | null
>;

export type VerifyResult =
  | { outcome: "verified"; seal: string; evidence: VerificationEvidence }
  | {
      outcome: "blocked";
      reason: string;
      detail: string;
      codes?: string[];
      seal: null;
      evidence: VerificationEvidence;
    };

const NO_EVIDENCE: VerificationEvidence = {
  verification_run: null,
  verification_cases: null,
  verification_output: null,
  gate_run: null,
  gate_cases: null,
  gate_output: null,
};

function blocked(
  reason: string,
  detail: string,
  evidence: VerificationEvidence = NO_EVIDENCE,
  codes?: string[],
): VerifyResult {
  return {
    outcome: "blocked",
    reason,
    detail,
    seal: null,
    evidence: { ...evidence },
    ...(codes ? { codes } : {}),
  };
}

/**
 * The base with the candidate applied, for the verifier's upload. The manifest is
 * parsed again under the base's own rules, and every file it changes must be the
 * base's, byte for byte (by its recorded base digest); an added file must be new.
 */
export function candidateOverlay(
  manifestBytes: Uint8Array,
  inputSha256: string,
): (tree: SourceTree) => TreeOverlay {
  return (tree) => {
    const base = candidateBaseOf(tree);
    const parsed = parseCandidateManifest(manifestBytes, {
      baseSha: tree.baseSha,
      inputSha256,
      rules: base.rules,
    });
    if (!parsed.ok) {
      const first = parsed.problems[0];
      return {
        ok: false,
        detail: `The candidate breaks the change rules: ${first.path ?? ""} ${first.detail}`.trim(),
      };
    }
    const entries = new Map(tree.entries.map((e) => [e.path, e]));
    for (const file of parsed.manifest.files) {
      const existing = entries.get(file.path);
      if (file.change === "added") {
        if (existing) return { ok: false, detail: `${file.path} already exists at the base` };
        // Every folder above it must be a folder: through a link or a file the
        // upload would write somewhere else. Paths are sorted, so a file this
        // candidate deletes is gone before a file below its path is added.
        const parts = file.path.split("/");
        for (let i = 1; i < parts.length; i += 1) {
          const above = entries.get(parts.slice(0, i).join("/"));
          if (above && above.type !== "directory") {
            return {
              ok: false,
              detail: `${file.path} is under ${above.path}, which is a ${above.type === "symlink" ? "link" : above.type} at the base, not a folder`,
            };
          }
        }
      } else {
        const bytes = base.file(file.path);
        if (
          !bytes ||
          existing?.type !== "file" ||
          existing.executable ||
          sha256Hex(bytes) !== file.baseSha256
        ) {
          return {
            ok: false,
            detail: `${file.path} at the base is not the file the candidate changed`,
          };
        }
      }
      const content = parsed.files.get(file.path);
      if (file.change === "deleted" || !content) {
        entries.delete(file.path);
        continue;
      }
      entries.set(file.path, {
        path: file.path,
        type: "file",
        executable: false,
        data: Buffer.from(content),
      });
      // Any folder an added file needs.
      const parts = file.path.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const dir = parts.slice(0, i).join("/");
        if (!entries.has(dir)) entries.set(dir, { path: dir, type: "directory" });
      }
    }
    const sorted: PackEntry[] = [...entries.values()].sort((a, b) =>
      Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
    );
    const items: ManifestItem[] = sorted
      .filter((e) => e.type === "file" || e.type === "symlink")
      .map((e) =>
        e.type === "file"
          ? {
              path: e.path,
              kind: "file",
              executable: e.executable === true,
              digestOrTarget: sha256Hex(e.data!),
            }
          : { path: e.path, kind: "symlink", executable: false, digestOrTarget: e.linkpath! },
      );
    return { ok: true, entries: sorted, manifest: manifestDigest(items) };
  };
}

/** The install receipt a retained setup output holds, or null. */
function setupInstall(bytes: Uint8Array): InstallReceipt | null {
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as {
      status?: unknown;
      receipts?: { install?: InstallReceipt };
    };
    return value.status === "ready" && value.receipts?.install ? value.receipts.install : null;
  } catch {
    return null;
  }
}

/** Why a harness run is not the pinned harness over the given cases, or null. */
function harnessProblem(
  run: HostHarnessRun,
  input: RepairAttemptInputV1,
  casesSha256: string,
): string | null {
  const versions = run.toolchain.versions;
  if (run.harness.sha256 !== input.recipe.harness.sha256) return "harness_changed";
  if (run.inputCasesSha256 !== casesSha256) return "case_mismatch";
  if (
    versions["traceroot-cli"] !== input.recipe.toolchain.cli ||
    versions["@traceroot-ai/traceroot"] !== input.recipe.toolchain.sdk ||
    versions.tsx !== input.recipe.toolchain.tsx ||
    run.toolchain.lockfileSha256 !== TOOLCHAIN_LOCKFILE_SHA256
  ) {
    return "toolchain_changed";
  }
  return null;
}

export async function verifyRepairCandidate(
  attempt: VerifyAttempt,
  deps: VerifyDeps,
  options: {
    deadlineMs: number;
    signal?: AbortSignal;
    authority: () => Promise<"lease_lost" | "cancelled" | null>;
  },
): Promise<VerifyResult> {
  const { input } = attempt;
  const { repository } = input;
  const env = deps.runtime.env ?? process.env;
  const deadlineAt = Date.now() + options.deadlineMs;
  const deadline = AbortSignal.timeout(options.deadlineMs);
  const stop = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const stopped = (evidence = NO_EVIDENCE): VerifyResult | null =>
    options.signal?.aborted
      ? blocked("cancelled", "The verification was stopped", evidence)
      : deadline.aborted
        ? blocked("deadline", "The verification did not finish in time", evidence)
        : null;
  const inputSha256 = repairInputSha256(input);

  if (attempt.state !== "verifying") {
    return blocked(
      "not_verifying",
      `Only a verifying attempt is verified; this one is ${attempt.state}`,
    );
  }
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

  // What the verification rests on, each read back by its pinned digest.
  let manifestBytes: Uint8Array;
  let caseBytes: Uint8Array;
  let baseline: { run: Uint8Array; cases: Uint8Array };
  let reproductionInstall: InstallReceipt | null = null;
  try {
    const read = (kind: Parameters<EvidenceStore["read"]>[0]["kind"], sha256: string) =>
      deps.evidence.read({ kind, sha256, signal: stop });
    manifestBytes = await read("candidate_manifest", attempt.manifest.sha256);
    caseBytes = await read("original_case", input.originalAssertion.casesSha256);
    baseline = {
      run: await read("baseline_run", input.reviewedBaseline.runSha256),
      cases: await read("baseline_cases", input.reviewedBaseline.casesSha256),
    };
    if (attempt.reproductionSetupSha256) {
      reproductionInstall = setupInstall(
        await read("setup_output", attempt.reproductionSetupSha256),
      );
    }
  } catch (error) {
    if (error instanceof RepairEvidenceError && (error.status === 404 || error.status === 409)) {
      return blocked(
        "evidence_missing",
        "Evidence the verification needs is not retained with its pinned digest",
      );
    }
    return (
      stopped() ??
      blocked("evidence_unavailable", `Repair evidence storage failed: ${(error as Error).message}`)
    );
  }
  if (!reproductionInstall) {
    return blocked(
      "reproduction_setup_missing",
      "The reproduction's install receipt is not retained",
    );
  }
  const originalCase = parseOriginalCaseJsonl(caseBytes);
  if (!originalCase || originalCase.id !== input.originalAssertion.caseId) {
    return blocked("original_case_invalid", "The retained original case is not the pinned case");
  }
  const lost = await options.authority();
  if (lost) return blocked(lost, "The attempt's lease is no longer held");

  const check = await checkRepairStart(
    {
      repository: { owner: repository.owner, name: repository.name, baseRef: repository.baseRef },
      baseSha: repository.baseSha,
      expect: { installationId: repository.installationId, repositoryId: repository.repositoryId },
    },
    { ...deps.check, signal: stop },
  );
  const early = stopped();
  if (early) return early;
  if (check.status === "blocked") return blocked(check.reason, check.detail);
  if (!checkMatchesInput(check, input)) {
    return blocked("pins_changed", "The base commit no longer checks out to the attempt's pins");
  }

  // The healthy dataset comes from the pinned base, as the overlay sees it.
  let healthyDataset: Buffer | undefined;
  const overlay = candidateOverlay(manifestBytes, inputSha256);
  const evidence: VerificationEvidence = { ...NO_EVIDENCE };
  const retain = async (
    kind: keyof VerificationEvidence,
    body: Uint8Array | null,
    exitCode: number | null = null,
  ) => {
    if (!body) return;
    const ref = await deps.evidence.write({ kind, body, exitCode });
    evidence[kind] = { ...ref, exitCode };
  };
  const runTimeout = () =>
    Math.max(1, Math.min(deps.harnessTimeoutMs ?? options.deadlineMs, deadlineAt - Date.now()));
  const baselineName = input.reviewedBaseline.runPath
    .split("/")
    .pop()!
    .replace(/\.json$/, "");

  type Ran =
    | { status: "blocked"; reason: string; detail: string }
    | { status: "ran"; original: HostHarnessRun; gate: HostHarnessRun };
  let outcome;
  try {
    outcome = await withRepairRuntime<Ran>(
      {
        projectId: attempt.projectId,
        attemptId: attempt.attemptId,
        kind: "verification",
        repository: { owner: repository.owner, name: repository.name, id: repository.repositoryId },
        baseSha: repository.baseSha,
        deadlineMs: Math.max(1, deadlineAt - Date.now()),
        overlay: (tree) => {
          healthyDataset = tree.file(input.recipe.healthyDataset.path);
          return overlay(tree);
        },
      },
      deps.runtime,
      async (runtime, receipts, signal) => {
        // The reproduction's setup output is the attempt's one; this install is judged against it.
        const differences = compareInstallReceipts(reproductionInstall!, receipts.install);
        if (differences.length > 0) {
          return {
            status: "blocked",
            reason: "install_mismatch",
            detail: `The verifier installed differently: ${differences.join("; ")}`,
          };
        }
        if (!healthyDataset || sha256Hex(healthyDataset) !== input.recipe.healthyDataset.sha256) {
          return {
            status: "blocked",
            reason: "dataset_missing",
            detail: "The base has no pinned healthy dataset",
          };
        }
        const original = await runtime.runHarness({
          casesJsonl: Buffer.from(caseBytes),
          timeoutMs: runTimeout(),
          signal,
        });
        await retain("verification_output", original.cliJson, original.exitCode);
        await retain("verification_run", original.runJson);
        await retain("verification_cases", original.casesJsonl);
        const between = await options.authority();
        if (between)
          return {
            status: "blocked",
            reason: between,
            detail: "The attempt's lease was lost during verification",
          };
        const gateRun = await runtime.runHarness({
          casesJsonl: healthyDataset,
          timeoutMs: runTimeout(),
          signal,
          gate: {
            name: baselineName,
            run: Buffer.from(baseline.run),
            cases: Buffer.from(baseline.cases),
          },
        });
        await retain("gate_output", gateRun.cliJson, gateRun.exitCode);
        await retain("gate_run", gateRun.runJson);
        await retain("gate_cases", gateRun.casesJsonl);
        return { status: "ran", original, gate: gateRun };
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
      "harness_error",
      `The verification could not run: ${(error as Error).message}`,
      evidence,
    );
  }
  if (outcome.status === "blocked") return blocked(outcome.reason, outcome.detail, evidence);
  const ran = outcome.value;
  if (ran.status === "blocked") return blocked(ran.reason, ran.detail, evidence);
  for (const run of [ran.original, ran.gate]) {
    if (run.cancelled)
      return stopped(evidence) ?? blocked("cancelled", "The verification was stopped", evidence);
    if (run.timedOut)
      return blocked("harness_timeout", "The harness did not finish in time", evidence);
  }
  if (ran.original.exitCode !== 0) {
    return blocked(
      "harness_error",
      `The original case's run exited with ${String(ran.original.exitCode ?? ran.original.signal)}`,
      evidence,
    );
  }
  const problem =
    harnessProblem(ran.original, input, input.originalAssertion.casesSha256) ??
    harnessProblem(ran.gate, input, input.recipe.healthyDataset.sha256);
  if (problem)
    return blocked(
      problem,
      "The host ran another harness, toolchain or set of cases than the pinned ones",
      evidence,
    );

  // The verdicts, from the retained bytes, as the worker reads them again.
  const verdict = judgeRepairVerification({
    originalCase,
    harnessVersion: input.recipe.harness.version,
    verification: { runJson: ran.original.runJson, casesJsonl: ran.original.casesJsonl },
    gate: {
      exitCode: ran.gate.exitCode,
      stdout: ran.gate.cliJson,
      runJson: ran.gate.runJson,
      casesJsonl: ran.gate.casesJsonl,
    },
    baselineCasesJsonl: baseline.cases,
  });
  if (verdict.status === "blocked")
    return blocked(verdict.reason, verdict.detail, evidence, verdict.codes);
  // The healthy run is the pinned dataset's too, as the baseline pair was at the start.
  const datasetProblem = checkBaselinePair({
    run: ran.gate.runJson!,
    cases: ran.gate.casesJsonl!,
    dataset: healthyDataset!,
    harnessVersion: input.recipe.harness.version,
  });
  if (datasetProblem) {
    return blocked(
      "gate_cases_mismatch",
      `The gate run is not the healthy dataset's: ${datasetProblem.detail}`,
      evidence,
    );
  }

  const receipts = {
    candidate_manifest: { ...attempt.manifest, exitCode: null },
    ...evidence,
  };
  if (Object.values(receipts).some((r) => r === null)) {
    return blocked("evidence_missing", "A run file of the verification was not saved", evidence);
  }
  const seal = repairVerificationSeal({
    attemptId: attempt.attemptId,
    baseSha: repository.baseSha,
    inputSha256,
    receipts: receipts as Parameters<typeof repairVerificationSeal>[0]["receipts"],
    verdicts: { original: "passed", healthy: "passed" },
  });
  return { outcome: "verified", seal, evidence };
}
