/**
 * Fresh verification's verdicts, read from retained evidence only. Pure: the
 * agent service judges with these as it verifies, and the worker judges again
 * from the retained bytes before it records `verified`.
 *
 * Two runs, two verdicts:
 *   - the original case alone, on the candidate: its harness score must be the
 *     JSON boolean `true` in the run files (`evaluateOriginalCaseRun`);
 *   - the healthy cases through the TraceRoot CLI's strict gate, against the
 *     reviewed baseline pair: `normalizeGateOutcome` reads the CLI's exit code
 *     and the `outcome` of its `--json` document, and `checkHealthyRun` checks the
 *     saved run is a whole, final run of exactly the baseline's cases, each
 *     passing.
 *
 * The CLI's exit codes, at the gate's head: 0 passed; 18 regressed (a required
 * check fails, errors or is missing); 17 the harness failed; 2 refused or a usage
 * error; 4 the baseline file is missing; 129, 130 and 143 interrupted. When more
 * than one applies the CLI exits with the highest-ranked: 18, then 17, then 2. A
 * refusal before anything runs (an unreadable baseline, an SDK too old) is a whole
 * `--json` document with `outcome: "refused"` and exit 2; a CLI too old to know
 * `--gate` also exits 2, with nothing on stdout. Only exit 0 with `outcome: "ok"`
 * and a gate block that passed with no reason passes; the gate's own `decision`
 * never decides alone, and any other exit code is blocked.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "./digest.ts";
import { evaluateOriginalCaseRun, jsonEqual, REPAIR_HARNESS_SCORER } from "./proof.ts";

export const GATE_EXIT_CODES = {
  passed: 0,
  usage: 2,
  notFound: 4,
  harness: 17,
  regressed: 18,
} as const;
export const GATE_INTERRUPTED_EXIT_CODES = [129, 130, 143] as const;

/**
 * Every reason code the gate gives, at the gate checkout's head, with the effects
 * it gives it with. `refused`: no comparable pair, so no quality verdict (exit 2).
 * `failed`: a required check fails, errors or is missing in the new run (exit 18).
 */
export const GATE_REASON_EFFECTS: Readonly<Record<string, readonly ("refused" | "failed")[]>> = {
  schema: ["refused"],
  identity: ["refused"],
  incomplete: ["refused"],
  dataset_revision: ["refused"],
  truncated: ["refused"],
  counts: ["refused"],
  no_policy: ["refused"],
  no_ownership: ["refused"],
  ownership: ["refused"],
  unversioned: ["refused"],
  builder_judge: ["refused"],
  uncovered: ["refused", "failed"],
  conditional: ["refused"],
  no_verdict: ["refused"],
  baseline_errors: ["refused"],
  baseline_fails: ["refused"],
  unjudged: ["refused"],
  non_finite: ["refused"],
  verdict_mismatch: ["refused"],
  not_comparable: ["refused"],
  added_scorer: ["refused"],
  added_metric: ["refused"],
  policy_changed: ["refused"],
  version_changed: ["refused"],
  evaluation_scope: ["refused"],
  missing_scorer: ["failed"],
  missing_metric: ["failed"],
  failing_checks: ["failed"],
  errored_cases: ["failed"],
  baseline_unreadable: ["refused"],
  sdk_too_old: ["refused"],
};

/** What one reason of a gate document is, by its code and effect; never a pass. */
export function gateReasonEffect(reason: unknown): "refused" | "failed" | "unknown" {
  if (typeof reason !== "object" || reason === null) return "unknown";
  const { code, effect } = reason as { code?: unknown; effect?: unknown };
  if (typeof code !== "string" || !Object.hasOwn(GATE_REASON_EFFECTS, code)) return "unknown";
  return (effect === "refused" || effect === "failed") && GATE_REASON_EFFECTS[code].includes(effect)
    ? effect
    : "unknown";
}

export type GateVerdict =
  | { status: "passed"; reason: null; detail: string; codes: [] }
  | {
      status: "blocked";
      reason:
        | "gate_regressed"
        | "gate_harness_failed"
        | "gate_refused"
        | "gate_usage"
        | "gate_baseline_missing"
        | "gate_interrupted"
        | "gate_inconsistent"
        | "gate_exit_unknown";
      detail: string;
      /** The document's reason codes, `effect:code`, an unknown one as `unknown:<code>`. */
      codes: string[];
    };

/** Most bytes of the CLI's `--json` document read. */
const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseDocument(stdout: Uint8Array): Obj | null {
  if (stdout.length === 0 || stdout.length > MAX_DOCUMENT_BYTES) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout));
    return isObj(value) ? value : null;
  } catch {
    return null;
  }
}

function reasonCodes(document: Obj | null): string[] {
  const gate = document?.gate;
  if (!isObj(gate) || !Array.isArray(gate.reasons)) return [];
  return gate.reasons.slice(0, 64).map((reason) => {
    const effect = gateReasonEffect(reason);
    const code = isObj(reason) && typeof reason.code === "string" ? reason.code.slice(0, 64) : "?";
    return effect === "unknown" ? `unknown:${code}` : `${effect}:${code}`;
  });
}

/**
 * The gate's verdict from the CLI's exit code (null when a signal ended it) and
 * its stdout. Passed only on exit 0 with `outcome: "ok"`, one new run, and a gate
 * block whose decision is `pass` with no reason and no failing check.
 */
export function normalizeGateOutcome(run: {
  exitCode: number | null;
  stdout: Uint8Array;
}): GateVerdict {
  const document = parseDocument(run.stdout);
  const codes = reasonCodes(document);
  const outcome = typeof document?.outcome === "string" ? document.outcome : null;
  const blocked = (reason: Extract<GateVerdict, { status: "blocked" }>["reason"], detail: string) =>
    ({ status: "blocked", reason, detail, codes }) as const;

  const { exitCode } = run;
  if (exitCode === null || (GATE_INTERRUPTED_EXIT_CODES as readonly number[]).includes(exitCode)) {
    return blocked("gate_interrupted", "The gate run was interrupted");
  }
  switch (exitCode) {
    case GATE_EXIT_CODES.passed: {
      const gate = document?.gate;
      const runs = document?.runs;
      if (
        outcome === "ok" &&
        isObj(gate) &&
        gate.decision === "pass" &&
        Array.isArray(gate.reasons) &&
        gate.reasons.length === 0 &&
        Array.isArray(gate.failing) &&
        gate.failing.length === 0 &&
        Array.isArray(runs) &&
        runs.length === 1
      ) {
        return {
          status: "passed",
          reason: null,
          detail: "The healthy cases passed the gate",
          codes: [],
        };
      }
      return blocked(
        "gate_inconsistent",
        `The CLI exited 0, but its document does not show a passed gate (outcome ${String(outcome)})`,
      );
    }
    case GATE_EXIT_CODES.regressed:
      return blocked("gate_regressed", "A healthy case regressed against the reviewed baseline");
    case GATE_EXIT_CODES.harness:
      return blocked("gate_harness_failed", "The healthy cases could not run to the end");
    case GATE_EXIT_CODES.usage:
      if (outcome === "refused") {
        const beforeRun = Array.isArray(document?.runs) && document.runs.length === 0;
        return blocked(
          "gate_refused",
          beforeRun
            ? "The gate refused before any case ran"
            : "The gate found no comparable pair of runs",
        );
      }
      // No document: a usage error, which is also how a CLI without `--gate` answers.
      return blocked(
        "gate_usage",
        "The CLI refused the gate's arguments; it may predate the strict gate",
      );
    case GATE_EXIT_CODES.notFound:
      return blocked(
        "gate_baseline_missing",
        "The CLI found no baseline run file at the path given",
      );
    default:
      return blocked(
        "gate_exit_unknown",
        `The CLI exited with ${exitCode}, which the gate never does`,
      );
  }
}

// ---------------------------------------------------------------------------
// The healthy run's identity
// ---------------------------------------------------------------------------

export type HealthyRunCheck = { ok: true } | { ok: false; reason: string; detail: string };

function text(bytes: Uint8Array | null): string | null {
  if (!bytes) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function lines(bytes: Uint8Array | null): string[] | null {
  return (
    text(bytes)
      ?.split("\n")
      .filter((line) => line.trim() !== "") ?? null
  );
}

function parse(text: string): Obj | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObj(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Whether the gate's saved run is a whole, final run of exactly the reviewed
 * baseline's cases (each id once, with the baseline's input and expected value)
 * and every case passed the harness's score at the harness version. Appended,
 * removed, duplicated or edited cases, a partial or truncated run, and a stale
 * run of other cases all fail here, whatever the CLI printed.
 */
export function checkHealthyRun(input: {
  runJson: Uint8Array | null;
  casesJsonl: Uint8Array | null;
  baselineCasesJsonl: Uint8Array;
  harnessVersion: string;
}): HealthyRunCheck {
  const fail = (reason: string, detail: string): HealthyRunCheck => ({ ok: false, reason, detail });
  // The run file is one JSON document, which the SDK writes over many lines;
  // the cases file has one case per line.
  const runText = text(input.runJson);
  const run = runText === null ? null : parse(runText);
  const caseLines = lines(input.casesJsonl);
  if (!run || !caseLines)
    return fail("gate_run_missing", "The gate run saved no readable run files");
  const counts = run.counts;
  const artifact = run.artifact;
  if (
    run.kind !== "eval_run" ||
    run.status !== "completed" ||
    run.run_mode !== "full" ||
    run.is_final !== true ||
    !isObj(artifact) ||
    artifact.payloads !== "complete"
  ) {
    return fail(
      "gate_run_incomplete",
      "The gate run is not one whole, final run with complete payloads",
    );
  }
  const baseline = lines(input.baselineCasesJsonl)?.map(parse) ?? null;
  if (!baseline || baseline.some((c) => !c || typeof c.case_id !== "string")) {
    return fail("baseline_unreadable", "The retained baseline cases cannot be read");
  }
  const expected = new Map(baseline.map((c) => [c!.case_id as string, c!]));
  const seen = new Set<string>();
  for (const text of caseLines) {
    const line = parse(text);
    const id = line?.case_id;
    if (!line || typeof id !== "string") {
      return fail("gate_cases_unreadable", "The gate run has a case line that cannot be read");
    }
    if (seen.has(id)) return fail("gate_cases_mismatch", `The gate run lists ${id} twice`);
    seen.add(id);
    const want = expected.get(id);
    if (!want)
      return fail("gate_cases_mismatch", `The gate run has a case the baseline does not: ${id}`);
    if (!jsonEqual(line.input, want.input) || !jsonEqual(line.expected, want.expected)) {
      return fail("gate_cases_mismatch", `The gate run's ${id} is not the baseline's case`);
    }
    const scores = Array.isArray(line.scores) ? line.scores : [];
    const harness = scores.filter((s) => isObj(s) && s.scorer_name === REPAIR_HARNESS_SCORER);
    if (
      line.task_error != null ||
      (Array.isArray(line.scorer_errors) && line.scorer_errors.length > 0) ||
      harness.length !== 1 ||
      (harness[0] as Obj).scorer_version !== input.harnessVersion ||
      (harness[0] as Obj).value !== true
    ) {
      return fail("healthy_case_failed", `The healthy case ${id} did not pass on the candidate`);
    }
  }
  if (seen.size !== expected.size) {
    return fail(
      "gate_cases_mismatch",
      `The gate run has ${seen.size} of the baseline's ${expected.size} cases`,
    );
  }
  const runCases = Array.isArray(run.cases) ? run.cases : null;
  if (
    !isObj(counts) ||
    counts.cases !== seen.size ||
    !runCases ||
    runCases.length !== seen.size ||
    !runCases.every((c) => isObj(c) && typeof c.case_id === "string" && seen.has(c.case_id))
  ) {
    return fail(
      "gate_run_incomplete",
      "The gate run's counts and cases do not match its case lines",
    );
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Both verdicts
// ---------------------------------------------------------------------------

export type RepairVerificationVerdict =
  | { status: "verified"; reason: null; detail: string }
  | { status: "blocked"; reason: string; detail: string; codes?: string[] };

/**
 * Both verdicts, from the retained files: the original case passed (its harness
 * score is `true` in the verification run's files), the gate passed (exit 0 with
 * outcome `ok`), and the gate's saved run is a whole run of exactly the baseline's
 * cases, each passing. The agent judges with this as it verifies; the worker
 * judges again from the retained bytes before recording `verified`.
 */
export function judgeRepairVerification(input: {
  originalCase: { id: string; input: unknown; expected: unknown };
  harnessVersion: string;
  verification: { runJson: Uint8Array | null; casesJsonl: Uint8Array | null };
  gate: {
    exitCode: number | null;
    stdout: Uint8Array;
    runJson: Uint8Array | null;
    casesJsonl: Uint8Array | null;
  };
  baselineCasesJsonl: Uint8Array;
}): RepairVerificationVerdict {
  const original = evaluateOriginalCaseRun({
    runJson: input.verification.runJson,
    casesJsonl: input.verification.casesJsonl,
    originalCase: input.originalCase,
    harnessVersion: input.harnessVersion,
  });
  if (original.status === "blocked") return { ...original, status: "blocked" };
  if (original.value !== true) {
    return {
      status: "blocked",
      reason: "original_case_failed",
      detail: "The original case still fails on the candidate",
    };
  }
  const gate = normalizeGateOutcome({ exitCode: input.gate.exitCode, stdout: input.gate.stdout });
  if (gate.status === "blocked") return gate;
  const healthy = checkHealthyRun({
    runJson: input.gate.runJson,
    casesJsonl: input.gate.casesJsonl,
    baselineCasesJsonl: input.baselineCasesJsonl,
    harnessVersion: input.harnessVersion,
  });
  if (!healthy.ok) return { status: "blocked", reason: healthy.reason, detail: healthy.detail };
  return {
    status: "verified",
    reason: null,
    detail: "The original case passed and the healthy cases passed the gate",
  };
}

// ---------------------------------------------------------------------------
// The sealed identity
// ---------------------------------------------------------------------------

/** One retained evidence object as the seal names it. */
export interface SealedReceipt {
  sha256: string;
  sizeBytes: number;
  exitCode: number | null;
}

/** The evidence a verified candidate rests on, by kind. */
export const REPAIR_SEALED_EVIDENCE = [
  "candidate_manifest",
  "verification_run",
  "verification_cases",
  "verification_output",
  "gate_run",
  "gate_cases",
  "gate_output",
] as const;
export type RepairSealedEvidenceKind = (typeof REPAIR_SEALED_EVIDENCE)[number];

export interface RepairVerificationSealInput {
  attemptId: string;
  baseSha: string;
  inputSha256: string;
  receipts: Readonly<Record<RepairSealedEvidenceKind, SealedReceipt>>;
  verdicts: { original: "passed"; healthy: "passed" };
}

/**
 * The verified candidate's identity: SHA-256 of a canonical document of the
 * attempt, the pinned base and input, every sealed object's receipt and both
 * verdicts. Each input is a write-once object or an immutable pin, so nothing
 * done later (a native eval edit, a new candidate) can produce the same seal.
 */
export function repairVerificationSeal(input: RepairVerificationSealInput): string {
  const receipts: Record<string, SealedReceipt> = {};
  for (const kind of REPAIR_SEALED_EVIDENCE) {
    const r = input.receipts[kind];
    receipts[kind] = { sha256: r.sha256, sizeBytes: r.sizeBytes, exitCode: r.exitCode };
  }
  const document = canonicalJson({
    version: 1,
    attemptId: input.attemptId,
    baseSha: input.baseSha,
    inputSha256: input.inputSha256,
    receipts,
    verdicts: input.verdicts,
  });
  return sha256Hex(new TextEncoder().encode(document));
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
