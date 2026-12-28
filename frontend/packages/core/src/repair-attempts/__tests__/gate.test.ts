/**
 * The gate verdict, the healthy run's identity and the seal. The gate documents
 * follow outputs recorded from the gate CLI at its checkout head (the shape of
 * the `--json` document, its outcomes, reasons and exit codes).
 */
import { describe, expect, it } from "vitest";
import {
  checkHealthyRun,
  judgeRepairVerification,
  GATE_REASON_EFFECTS,
  gateReasonEffect,
  normalizeGateOutcome,
  REPAIR_SEALED_EVIDENCE,
  repairVerificationSeal,
  type RepairVerificationSealInput,
} from "../gate.ts";

const enc = (value: unknown) =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

const reason = (effect: string, code: string) => ({ effect, code, message: `${code} message` });

/** A `--json` document as the gate CLI prints it. */
function doc(overrides: {
  outcome: string;
  decision?: string;
  reasons?: unknown[];
  failing?: unknown[];
  runs?: unknown[];
  gate?: unknown;
}) {
  return {
    schema_version: 1,
    outcome: overrides.outcome,
    file: "evals/repair-harness-v1.eval.ts",
    sdk: { name: "@traceroot-ai/traceroot", version: "0.8.4" },
    project_id: null,
    runs: overrides.runs ?? [
      { local_run_id: "run_new", path: ".traceroot/eval/runs/run_new.json" },
    ],
    baseline: { local_run_id: "run_base", path: "/tmp/baseline/run.json" },
    verdict: null,
    failure: null,
    gate:
      overrides.gate === undefined
        ? {
            decision: overrides.decision ?? "pass",
            reasons: overrides.reasons ?? [],
            failing: overrides.failing ?? [],
            required: [],
            notes: [],
            baseline: { local_run_id: "run_base" },
            candidate: { local_run_id: "run_new" },
          }
        : overrides.gate,
  };
}

const FAILING = {
  case_id: "faq-shipping",
  scorer: "repair_subset_match",
  metric: "repair_subset_match",
  reason: "failed",
  value: false,
  error: null,
};

describe("the gate verdict", () => {
  it("passes only exit 0 with outcome ok and a gate that passed with no reason", () => {
    expect(normalizeGateOutcome({ exitCode: 0, stdout: enc(doc({ outcome: "ok" })) })).toEqual({
      status: "passed",
      reason: null,
      detail: expect.any(String),
      codes: [],
    });
  });

  it.each([
    ["no document", ""],
    ["a document that is not JSON", "ok"],
    ["a plain run with no gate block (no --gate)", doc({ outcome: "ok", gate: null })],
    ["outcome regressed", doc({ outcome: "regressed" })],
    ["a gate that failed", doc({ outcome: "ok", decision: "fail" })],
    ["a gate that refused", doc({ outcome: "ok", decision: "refused" })],
    ["a reason", doc({ outcome: "ok", reasons: [reason("failed", "failing_checks")] })],
    ["an unknown reason code", doc({ outcome: "ok", reasons: [reason("refused", "brand_new")] })],
    ["a failing check", doc({ outcome: "ok", failing: [FAILING] })],
    ["two new runs", doc({ outcome: "ok", runs: [{}, {}] })],
    ["no new run", doc({ outcome: "ok", runs: [] })],
  ])("never passes exit 0 with %s", (_label, body) => {
    expect(normalizeGateOutcome({ exitCode: 0, stdout: enc(body) })).toMatchObject({
      status: "blocked",
      reason: "gate_inconsistent",
    });
  });

  it("is regressed on exit 18, keeping the failing reason", () => {
    const stdout = enc(
      doc({
        outcome: "regressed",
        decision: "fail",
        reasons: [reason("failed", "failing_checks")],
        failing: [FAILING],
      }),
    );
    expect(normalizeGateOutcome({ exitCode: 18, stdout })).toEqual({
      status: "blocked",
      reason: "gate_regressed",
      detail: expect.any(String),
      codes: ["failed:failing_checks"],
    });
  });

  describe("the CLI's precedence, 18 over 17 over 2", () => {
    it("a regression with a harness failure exits 18: regressed", () => {
      const stdout = enc(
        doc({
          outcome: "regressed",
          decision: "fail",
          reasons: [reason("failed", "failing_checks")],
        }),
      );
      expect(normalizeGateOutcome({ exitCode: 18, stdout }).reason).toBe("gate_regressed");
    });

    it("a refusal after the run with a harness failure exits 17: harness failed", () => {
      const stdout = enc(
        doc({
          outcome: "failed",
          decision: "refused",
          reasons: [reason("refused", "dataset_revision"), reason("refused", "not_comparable")],
        }),
      );
      expect(normalizeGateOutcome({ exitCode: 17, stdout })).toMatchObject({
        reason: "gate_harness_failed",
        codes: ["refused:dataset_revision", "refused:not_comparable"],
      });
    });

    it("a refusal before the run with a harness failure still exits 2: refused", () => {
      const stdout = enc(
        doc({
          outcome: "refused",
          decision: "refused",
          runs: [],
          reasons: [reason("refused", "dataset_revision")],
        }),
      );
      expect(normalizeGateOutcome({ exitCode: 2, stdout })).toMatchObject({
        reason: "gate_refused",
        detail: "The gate refused before any case ran",
      });
    });
  });

  it.each([
    ["an SDK too old", reason("refused", "sdk_too_old")],
    ["an unreadable baseline", reason("refused", "baseline_unreadable")],
  ])("is refused before any case runs for %s: a whole document, exit 2", (_label, r) => {
    const stdout = enc(
      doc({
        outcome: "refused",
        runs: [],
        gate: {
          decision: "refused",
          reasons: [r],
          failing: [],
          required: [],
          notes: [],
          baseline: null,
          candidate: null,
        },
      }),
    );
    expect(normalizeGateOutcome({ exitCode: 2, stdout })).toMatchObject({
      status: "blocked",
      reason: "gate_refused",
      detail: "The gate refused before any case ran",
      codes: [`refused:${r.code}`],
    });
  });

  it("is refused when the runs cannot be compared", () => {
    const stdout = enc(
      doc({
        outcome: "refused",
        decision: "refused",
        reasons: [reason("refused", "not_comparable")],
      }),
    );
    expect(normalizeGateOutcome({ exitCode: 2, stdout })).toMatchObject({
      reason: "gate_refused",
      detail: "The gate found no comparable pair of runs",
    });
  });

  it("blocks a CLI too old for --gate: exit 2 and nothing on stdout (CLI 0.10.0)", () => {
    expect(normalizeGateOutcome({ exitCode: 2, stdout: new Uint8Array() })).toMatchObject({
      status: "blocked",
      reason: "gate_usage",
    });
  });

  it("blocks a missing baseline file: exit 4", () => {
    expect(normalizeGateOutcome({ exitCode: 4, stdout: new Uint8Array() })).toMatchObject({
      reason: "gate_baseline_missing",
    });
  });

  it.each([129, 130, 143, null])("is interrupted on %s", (exitCode) => {
    expect(
      normalizeGateOutcome({ exitCode, stdout: enc(doc({ outcome: "interrupted" })) }),
    ).toMatchObject({
      reason: "gate_interrupted",
    });
  });

  it.each([1, 3, 5, 16, 19, 137, 255, -1])(
    "blocks any other exit code (%s), whatever it printed",
    (exitCode) => {
      expect(normalizeGateOutcome({ exitCode, stdout: enc(doc({ outcome: "ok" })) })).toMatchObject(
        {
          status: "blocked",
          reason: "gate_exit_unknown",
        },
      );
    },
  );
});

describe("the gate's reason codes", () => {
  it("knows the 31 codes of the gate checkout's head", () => {
    expect(Object.keys(GATE_REASON_EFFECTS)).toHaveLength(31);
  });

  it.each(Object.entries(GATE_REASON_EFFECTS))("treats %s by its effect", (code, effects) => {
    for (const effect of ["refused", "failed"] as const) {
      expect(gateReasonEffect({ code, effect })).toBe(
        effects.includes(effect) ? effect : "unknown",
      );
    }
    // Any reason at all keeps exit 0 from passing.
    const stdout = enc(
      doc({ outcome: "ok", reasons: [{ code, effect: effects[0], message: "m" }] }),
    );
    expect(normalizeGateOutcome({ exitCode: 0, stdout }).status).toBe("blocked");
  });

  it.each([
    [{ code: "brand_new", effect: "refused" }],
    [{ code: "failing_checks", effect: "warned" }],
    [{ code: "toString", effect: "refused" }],
    [null],
    ["failing_checks"],
  ])("never reads an unknown code or effect as known (%j)", (r) => {
    expect(gateReasonEffect(r)).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------

const HARNESS = "1";
const BASELINE = [
  { case_id: "faq-shipping", input: { q: "shipping?" }, expected: { tool: "faq.search" } },
  { case_id: "order-status", input: { q: "where?" }, expected: { tool: "orders.get" } },
  { case_id: "greeting", input: { q: "hi" }, expected: { tool: "small_talk" } },
];

function caseLine(
  c: { case_id: string; input: unknown; expected: unknown },
  overrides: Record<string, unknown> = {},
) {
  return {
    schema_version: "1",
    case_id: c.case_id,
    status: "not_scored",
    input: c.input,
    output: c.expected,
    expected: c.expected,
    scores: [
      { scorer_name: "repair_subset_match", scorer_version: HARNESS, value: true, passed: true },
    ],
    scorer_errors: [],
    task_error: null,
    ...overrides,
  };
}

function gateRun(cases: Record<string, unknown>[], overrides: Record<string, unknown> = {}) {
  return {
    runJson: enc({
      schema_version: "1",
      kind: "eval_run",
      status: "completed",
      run_mode: "full",
      is_final: true,
      artifact: { payloads: "complete" },
      counts: { cases: cases.length },
      cases: cases.map((c) => ({ case_id: c.case_id })),
      ...overrides,
    }),
    casesJsonl: enc(cases.map((c) => JSON.stringify(c)).join("\n") + "\n"),
  };
}

const baselineCasesJsonl = enc(BASELINE.map((c) => JSON.stringify(caseLine(c))).join("\n") + "\n");
const check = (files: { runJson: Uint8Array | null; casesJsonl: Uint8Array | null }) =>
  checkHealthyRun({ ...files, baselineCasesJsonl, harnessVersion: HARNESS });

describe("the healthy run's identity", () => {
  it("accepts a whole run of exactly the baseline's cases, each passing", () => {
    expect(check(gateRun(BASELINE.map((c) => caseLine(c))))).toEqual({ ok: true });
  });

  it.each([
    [
      "an appended case",
      [...BASELINE.map((c) => caseLine(c)), caseLine({ case_id: "extra", input: 1, expected: 1 })],
      "gate_cases_mismatch",
    ],
    [
      "a removed case (a subset)",
      BASELINE.slice(0, 2).map((c) => caseLine(c)),
      "gate_cases_mismatch",
    ],
    [
      "a duplicate case",
      [...BASELINE.map((c) => caseLine(c)), caseLine(BASELINE[0])],
      "gate_cases_mismatch",
    ],
    [
      "an edited input",
      [
        caseLine({ ...BASELINE[0], input: { q: "other" } }),
        ...BASELINE.slice(1).map((c) => caseLine(c)),
      ],
      "gate_cases_mismatch",
    ],
    [
      "an edited expected value",
      [
        caseLine({ ...BASELINE[0], expected: { tool: "x" } }),
        ...BASELINE.slice(1).map((c) => caseLine(c)),
      ],
      "gate_cases_mismatch",
    ],
    [
      "a stale run of other cases",
      [caseLine({ case_id: "old", input: 1, expected: 1 })],
      "gate_cases_mismatch",
    ],
    [
      "a failing case",
      [
        caseLine(BASELINE[0], {
          scores: [{ scorer_name: "repair_subset_match", scorer_version: HARNESS, value: false }],
        }),
        ...BASELINE.slice(1).map((c) => caseLine(c)),
      ],
      "healthy_case_failed",
    ],
    [
      'a "true" string',
      [
        caseLine(BASELINE[0], {
          scores: [{ scorer_name: "repair_subset_match", scorer_version: HARNESS, value: "true" }],
        }),
        ...BASELINE.slice(1).map((c) => caseLine(c)),
      ],
      "healthy_case_failed",
    ],
    [
      "another harness version (a grader change)",
      [
        caseLine(BASELINE[0], {
          scores: [{ scorer_name: "repair_subset_match", scorer_version: "2", value: true }],
        }),
        ...BASELINE.slice(1).map((c) => caseLine(c)),
      ],
      "healthy_case_failed",
    ],
    [
      "no harness score",
      [caseLine(BASELINE[0], { scores: [] }), ...BASELINE.slice(1).map((c) => caseLine(c))],
      "healthy_case_failed",
    ],
    [
      "two harness scores",
      [
        caseLine(BASELINE[0], {
          scores: [
            { scorer_name: "repair_subset_match", scorer_version: HARNESS, value: true },
            { scorer_name: "repair_subset_match", scorer_version: HARNESS, value: false },
          ],
        }),
        ...BASELINE.slice(1).map((c) => caseLine(c)),
      ],
      "healthy_case_failed",
    ],
    [
      "a task error",
      [caseLine(BASELINE[0], { task_error: "boom" }), ...BASELINE.slice(1).map((c) => caseLine(c))],
      "healthy_case_failed",
    ],
  ])("refuses %s", (_label, cases, reason) => {
    expect(check(gateRun(cases as Record<string, unknown>[]))).toMatchObject({ ok: false, reason });
  });

  it.each([
    ["truncated payloads", { artifact: { payloads: "truncated" } }],
    ["an incomplete run", { status: "incomplete" }],
    ["a partial run", { run_mode: "partial" }],
    ["a run that is not final", { is_final: false }],
    ["counts that disagree", { counts: { cases: 2 } }],
    ["run cases that disagree", { cases: [{ case_id: "faq-shipping" }] }],
    ["another kind", { kind: "comparison" }],
  ])("refuses a run with %s", (_label, overrides) => {
    expect(
      check(
        gateRun(
          BASELINE.map((c) => caseLine(c)),
          overrides,
        ),
      ).ok,
    ).toBe(false);
  });

  it("reads the run file as one JSON document, spaced as the SDK writes it or not", () => {
    const files = gateRun(BASELINE.map((c) => caseLine(c)));
    const runDoc: unknown = JSON.parse(new TextDecoder().decode(files.runJson));
    // The SDK writes the run file with JSON.stringify(runDoc, null, 2).
    const pretty = enc(JSON.stringify(runDoc, null, 2));
    expect(check({ ...files, runJson: pretty })).toEqual({ ok: true });
    expect(check({ ...files, runJson: enc(`${JSON.stringify(runDoc, null, 2)}\n`) })).toEqual({
      ok: true,
    });
    // Two documents are not one run.
    const two = enc(`${JSON.stringify(runDoc)}\n${JSON.stringify(runDoc)}\n`);
    expect(check({ ...files, runJson: two })).toMatchObject({ reason: "gate_run_missing" });
  });

  it("refuses missing or unreadable run files", () => {
    const files = gateRun(BASELINE.map((c) => caseLine(c)));
    expect(check({ runJson: null, casesJsonl: files.casesJsonl })).toMatchObject({
      reason: "gate_run_missing",
    });
    expect(check({ runJson: files.runJson, casesJsonl: null })).toMatchObject({
      reason: "gate_run_missing",
    });
    expect(check({ runJson: new Uint8Array([0xff]), casesJsonl: files.casesJsonl }).ok).toBe(false);
  });
});

describe("the seal", () => {
  const receipt = (n: number) => ({
    sha256: n.toString(16).padStart(64, "0"),
    sizeBytes: n,
    exitCode: null,
  });
  const base: RepairVerificationSealInput = {
    attemptId: "att_1",
    baseSha: "a".repeat(40),
    inputSha256: "b".repeat(64),
    receipts: Object.fromEntries(
      REPAIR_SEALED_EVIDENCE.map((k, i) => [k, receipt(i + 1)]),
    ) as RepairVerificationSealInput["receipts"],
    verdicts: { original: "passed", healthy: "passed" },
  };

  it("is stable for the same evidence", () => {
    expect(repairVerificationSeal(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(repairVerificationSeal(structuredClone(base))).toBe(repairVerificationSeal(base));
  });

  it.each([...REPAIR_SEALED_EVIDENCE])("changes when the %s receipt changes", (kind) => {
    const withReceipt = (change: object) => ({
      ...base,
      receipts: { ...base.receipts, [kind]: { ...base.receipts[kind], ...change } },
    });
    const seal = repairVerificationSeal(base);
    expect(repairVerificationSeal(withReceipt({ sha256: "f".repeat(64) }))).not.toBe(seal);
    expect(repairVerificationSeal(withReceipt({ sizeBytes: 999 }))).not.toBe(seal);
    expect(repairVerificationSeal(withReceipt({ exitCode: 1 }))).not.toBe(seal);
  });

  it("changes with the attempt, base or input", () => {
    for (const change of [
      { attemptId: "att_2" },
      { baseSha: "c".repeat(40) },
      { inputSha256: "d".repeat(64) },
    ]) {
      expect(repairVerificationSeal({ ...base, ...change })).not.toBe(repairVerificationSeal(base));
    }
  });
});

describe("both verdicts", () => {
  const ORIGINAL = {
    id: "refund-create",
    input: { intent: "refund" },
    expected: { tool: "refunds.create" },
  };
  function originalRun(value: unknown) {
    const scores = [
      {
        scorer_name: "repair_subset_match",
        scorer_version: HARNESS,
        value,
        passed: value === true,
      },
    ];
    const line = {
      ...caseLine({ case_id: ORIGINAL.id, input: ORIGINAL.input, expected: ORIGINAL.expected }),
      scores,
    };
    return {
      runJson: enc({
        schema_version: "1",
        kind: "eval_run",
        status: "completed",
        run_mode: "full",
        is_final: true,
        scorers: [{ name: "repair_subset_match", version: HARNESS }],
        counts: { cases: 1, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 1 },
        artifact: { payloads: "complete" },
        cases: [{ case_id: ORIGINAL.id, scores }],
      }),
      casesJsonl: enc(`${JSON.stringify(line)}\n`),
    };
  }
  const healthy = gateRun(BASELINE.map((c) => caseLine(c)));
  const judge = (over: {
    original?: unknown;
    exitCode?: number;
    stdout?: Uint8Array;
    gateFiles?: typeof healthy;
  }) =>
    judgeRepairVerification({
      originalCase: ORIGINAL,
      harnessVersion: HARNESS,
      verification: originalRun("original" in over ? over.original : true),
      gate: {
        exitCode: over.exitCode ?? 0,
        stdout: over.stdout ?? enc(doc({ outcome: "ok" })),
        ...(over.gateFiles ?? healthy),
      },
      baselineCasesJsonl,
    });

  it("verifies a candidate whose original case passes and whose healthy cases pass the gate", () => {
    expect(judge({})).toMatchObject({ status: "verified" });
  });

  it("never verifies an unchanged failing candidate, though every CLI exited 0", () => {
    expect(judge({ original: false })).toMatchObject({
      status: "blocked",
      reason: "original_case_failed",
    });
  });

  it.each([null, "true", 1, "NaN"])(
    "never reads a non-boolean original score (%j) as a pass",
    (value) => {
      expect(judge({ original: value })).toMatchObject({
        status: "blocked",
        reason: "score_not_boolean",
      });
    },
  );

  it("is blocked by a regressed gate even with healthy-looking files", () => {
    const stdout = enc(
      doc({
        outcome: "regressed",
        decision: "fail",
        reasons: [reason("failed", "failing_checks")],
      }),
    );
    expect(judge({ exitCode: 18, stdout })).toMatchObject({
      status: "blocked",
      reason: "gate_regressed",
    });
  });

  it("is blocked when the gate passed over other cases than the baseline's", () => {
    const subset = gateRun(BASELINE.slice(1).map((c) => caseLine(c)));
    expect(judge({ gateFiles: subset })).toMatchObject({
      status: "blocked",
      reason: "gate_cases_mismatch",
    });
  });
});
