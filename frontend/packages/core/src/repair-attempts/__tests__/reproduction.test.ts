import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RepairAttemptInputV1Schema } from "../contracts.ts";
import {
  agentSupportsRepair,
  checkMatchesInput,
  confirmationMatches,
  originalCaseJsonl,
  originalCaseSha256,
  parseOriginalCaseJsonl,
  PrepareRepairAttemptRequestSchema,
  RepairOriginalCaseSchema,
  REPAIR_START_BODY_MAX_BYTES,
  RepairReproduceAnswerSchema,
  RepairReproduceRequestSchema,
  RepairStartCheckSchema,
  repairInputFromCheck,
  startRepeatsAttempt,
  StartRepairAttemptRequestSchema,
  type RepairStartCheckReady,
} from "../reproduction.ts";
import { validInput } from "./fixtures.ts";

const CASE = {
  id: "refund-routing",
  input: { orderId: "o-77", intent: "refund" },
  expected: { tool: "refunds.create" },
};

function readyCheck(): RepairStartCheckReady {
  const input = validInput();
  const { confirmed: _c, ...baseline } = input.reviewedBaseline;
  return {
    status: "ready",
    repository: input.repository,
    recipe: input.recipe,
    reviewedBaseline: baseline,
  };
}

describe("the original case", () => {
  it("serializes as one canonical JSONL line whose digest is stable", () => {
    const bytes = originalCaseJsonl(CASE);
    expect(new TextDecoder().decode(bytes)).toBe(
      '{"expected":{"tool":"refunds.create"},"id":"refund-routing","input":{"intent":"refund","orderId":"o-77"}}\n',
    );
    const reordered = {
      expected: CASE.expected,
      input: { intent: "refund", orderId: "o-77" },
      id: CASE.id,
    };
    expect(originalCaseSha256(reordered)).toBe(originalCaseSha256(CASE));
    expect(originalCaseSha256(CASE)).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("reads back only its own canonical bytes", () => {
    expect(parseOriginalCaseJsonl(originalCaseJsonl(CASE))).toEqual(CASE);
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(parseOriginalCaseJsonl(enc(`${JSON.stringify(CASE)}\n`))).toBeNull(); // not canonical
    const line = new TextDecoder().decode(originalCaseJsonl(CASE));
    expect(parseOriginalCaseJsonl(enc(line + line))).toBeNull(); // two cases
    expect(parseOriginalCaseJsonl(enc(line.trimEnd()))).toBeNull(); // no newline
    expect(parseOriginalCaseJsonl(new Uint8Array([0xff, 0x0a]))).toBeNull();
  });

  it.each([
    ["an empty expected object", { ...CASE, expected: {} }],
    ["an empty expected array", { ...CASE, expected: [] }],
    ["a missing expected value", { id: CASE.id, input: CASE.input }],
    ["an id that is not an identifier", { ...CASE, id: "../x" }],
    ["an unknown field", { ...CASE, note: "x" }],
    ["an expected value nested too deep", { ...CASE, expected: nest(40) }],
    ["a non-finite number", { ...CASE, input: { n: Number.NaN } }],
    ["a value JSON cannot carry", { ...CASE, input: { at: new Date(0) } }],
    ["an oversized case", { ...CASE, input: { text: "x".repeat(1024 * 1024) } }],
  ])("refuses %s", (_label, value) => {
    expect(RepairOriginalCaseSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    ["input", { ...CASE, input: { ids: [1, JSON.parse("9007199254740993")] } }, "input.ids.1"],
    ["input", { ...CASE, input: { amount: -(2 ** 53) } }, "input.amount"],
    ["expected", { ...CASE, expected: { user: { id: 1e20 } } }, "expected.user.id"],
    ["expected", { ...CASE, expected: JSON.parse("1e400") }, "expected"],
  ])("refuses a number past ±(2^53 − 1) in the %s, naming it", (_part, value, path) => {
    const issues = RepairOriginalCaseSchema.safeParse(value).error?.issues ?? [];
    expect(issues.map((issue) => issue.path.join("."))).toEqual([path]);
    expect(issues[0].message).toMatch(/within ±9007199254740991; .* as a string/);
  });

  it("accepts numbers a JSON reader keeps, at both bounds and with fractions", () => {
    const input = [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0.1, -2.5];
    expect(RepairOriginalCaseSchema.safeParse({ ...CASE, input }).success).toBe(true);
  });

  it.each([
    ["a value", { ...CASE, input: { notes: ["ok", "a\ud800b"] } }, "input.notes.1"],
    ["the expected value", { ...CASE, expected: { text: "\udc00" } }, "expected.text"],
    ["a key", { ...CASE, input: { meta: { "k\ud83d": 1 } } }, "input.meta.k\ud83d"],
  ])("refuses an unpaired surrogate in %s, naming it", (_part, value, path) => {
    const issues = RepairOriginalCaseSchema.safeParse(value).error?.issues ?? [];
    expect(issues.map((issue) => issue.path.join("."))).toEqual([path]);
    expect(issues[0].message).toMatch(/unpaired surrogate/);
  });

  it("accepts text outside the basic plane, whose pairs are whole", () => {
    const input = { "key 🙂": "𝒳 and 🙂🙂" };
    expect(RepairOriginalCaseSchema.safeParse({ ...CASE, input }).success).toBe(true);
  });

  it("answers a very deep or very long value instead of failing on it", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 20_000; i += 1) deep = [deep];
    expect(RepairOriginalCaseSchema.safeParse({ ...CASE, expected: deep }).success).toBe(false);
    const long = new Array(200_000).fill(1);
    expect(RepairOriginalCaseSchema.safeParse({ ...CASE, expected: long }).success).toBe(true);
  });

  it("accepts nesting up to the bound", () => {
    expect(RepairOriginalCaseSchema.safeParse({ ...CASE, expected: nest(31) }).success).toBe(true);
    expect(RepairOriginalCaseSchema.safeParse({ ...CASE, expected: nest(32) }).success).toBe(false);
  });

  it("accepts a scalar expected value", () => {
    expect(
      RepairOriginalCaseSchema.safeParse({ ...CASE, expected: "refunds.create" }).success,
    ).toBe(true);
  });
});

function nest(depth: number): unknown {
  let value: unknown = { leaf: true };
  for (let i = 0; i < depth; i += 1) value = { next: value };
  return value;
}

describe("prepare and start bodies", () => {
  const prepare = {
    source: { traceId: "t1", spanId: null, findingId: "f1", signalId: null },
    repository: { owner: "acme", name: "agent-app", baseRef: "main" },
    originalCase: CASE,
  };
  const confirm = {
    baseSha: "a".repeat(40),
    baselineRunSha256: "6".repeat(64),
    baselineCasesSha256: "7".repeat(64),
    lastChangedCommit: "b".repeat(40),
  };

  it("parses strictly", () => {
    expect(PrepareRepairAttemptRequestSchema.safeParse(prepare).success).toBe(true);
    expect(PrepareRepairAttemptRequestSchema.safeParse({ ...prepare, extra: 1 }).success).toBe(
      false,
    );
    expect(
      PrepareRepairAttemptRequestSchema.safeParse({
        ...prepare,
        repository: { ...prepare.repository, installationId: 1 },
      }).success,
    ).toBe(false);
    const start = { ...prepare, idempotencyKey: "k1", sessionId: null, confirm };
    expect(StartRepairAttemptRequestSchema.safeParse(start).success).toBe(true);
    expect(
      StartRepairAttemptRequestSchema.safeParse({ ...start, confirm: { ...confirm, x: 1 } })
        .success,
    ).toBe(false);
    const { confirm: _omit, ...unconfirmed } = start;
    expect(StartRepairAttemptRequestSchema.safeParse(unconfirmed).success).toBe(false);
  });

  it("refuses a body over the size bound before reading any field", () => {
    const huge = {
      ...prepare,
      originalCase: { ...CASE, input: { text: "x".repeat(REPAIR_START_BODY_MAX_BYTES) } },
    };
    const bodies: Array<[typeof PrepareRepairAttemptRequestSchema, unknown]> = [
      [PrepareRepairAttemptRequestSchema, huge],
      [
        StartRepairAttemptRequestSchema,
        { ...huge, idempotencyKey: "k1", sessionId: null, confirm },
      ],
    ];
    for (const [schema, body] of bodies) {
      const parsed = schema.safeParse(body);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues.map((i) => i.message)).toEqual([
        `body must serialize to at most ${REPAIR_START_BODY_MAX_BYTES} bytes`,
      ]);
    }
    // Under the body bound, the case's own 1 MiB limit still applies.
    const overCase = {
      ...prepare,
      originalCase: { ...CASE, input: { text: "x".repeat(1024 * 1024 + 1024) } },
    };
    const parsed = PrepareRepairAttemptRequestSchema.safeParse(overCase);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((i) => i.message).join(" ")).not.toContain("body must");
  });

  it("builds a valid pinned input with the confirmation and the case digest", () => {
    const check = readyCheck();
    const input = repairInputFromCheck({ source: prepare.source, check, originalCase: CASE });
    expect(RepairAttemptInputV1Schema.safeParse(input).success).toBe(true);
    expect(input.reviewedBaseline.confirmed).toBe(true);
    expect(input.originalAssertion).toEqual({
      caseId: CASE.id,
      casesSha256: originalCaseSha256(CASE),
    });
    expect(checkMatchesInput(check, input)).toBe(true);
    const moved = { ...check, recipe: { ...check.recipe, configSha256: "9".repeat(64) } };
    expect(checkMatchesInput(moved, input)).toBe(false);
  });

  it("matches a confirmation only when the base and baseline pair are unchanged", () => {
    const check = readyCheck();
    const ok = {
      baseSha: check.repository.baseSha,
      baselineRunSha256: check.reviewedBaseline.runSha256,
      baselineCasesSha256: check.reviewedBaseline.casesSha256,
      lastChangedCommit: check.reviewedBaseline.lastChangedCommit,
    };
    expect(confirmationMatches(check, ok)).toBe(true);
    expect(confirmationMatches(check, { ...ok, baselineRunSha256: "0".repeat(64) })).toBe(false);
    expect(confirmationMatches(check, { ...ok, baseSha: "c".repeat(40) })).toBe(false);
    expect(confirmationMatches(check, { ...ok, lastChangedCommit: "c".repeat(40) })).toBe(false);
  });
});

describe("a repeated start", () => {
  const source = { traceId: "t1", spanId: null, findingId: "f1", signalId: null };
  const check = readyCheck();
  const { owner, name, baseRef } = check.repository;
  const start = {
    source,
    repository: { owner, name, baseRef },
    originalCase: CASE,
    idempotencyKey: "k1",
    sessionId: "s1",
    confirm: {
      baseSha: check.repository.baseSha,
      baselineRunSha256: check.reviewedBaseline.runSha256,
      baselineCasesSha256: check.reviewedBaseline.casesSha256,
      lastChangedCommit: check.reviewedBaseline.lastChangedCommit,
    },
  };
  const attempt = {
    sessionId: "s1",
    inputVersion: 1,
    input: repairInputFromCheck({ source, check, originalCase: CASE }),
  };

  it("matches the attempt it created, whatever order its fields arrive in", () => {
    expect(startRepeatsAttempt(StartRepairAttemptRequestSchema.parse(start), attempt)).toBe(true);
    const originalCase = { ...CASE, input: { intent: "refund", orderId: "o-77" } };
    expect(startRepeatsAttempt({ ...start, originalCase }, attempt)).toBe(true);
    // Its chat was deleted since, which clears the link, or it was started without one.
    expect(startRepeatsAttempt(start, { ...attempt, sessionId: null })).toBe(true);
  });

  it.each([
    ["failure", { source: { ...source, traceId: "t2" } }],
    ["branch", { repository: { owner, name, baseRef: "release" } }],
    ["original case", { originalCase: { ...CASE, input: "another" } }],
    ["chat", { sessionId: null }],
    ["confirmed baseline", { confirm: { ...start.confirm, baselineRunSha256: "0".repeat(64) } }],
    ["confirmed commit", { confirm: { ...start.confirm, baseSha: "c".repeat(40) } }],
  ])("does not match with another %s", (_what, changed) => {
    expect(startRepeatsAttempt({ ...start, ...changed }, attempt)).toBe(false);
  });

  it("does not match an input this build cannot read", () => {
    expect(startRepeatsAttempt(start, { ...attempt, inputVersion: 2 })).toBe(false);
  });
});

describe("agent service messages", () => {
  it("accepts a check answer that is ready or blocked, and nothing else", () => {
    expect(RepairStartCheckSchema.safeParse(readyCheck()).success).toBe(true);
    expect(
      RepairStartCheckSchema.safeParse({ status: "blocked", reason: "x_y", detail: "d" }).success,
    ).toBe(true);
    expect(
      RepairStartCheckSchema.safeParse({ status: "blocked", reason: "Free text!", detail: "d" })
        .success,
    ).toBe(false);
    expect(RepairStartCheckSchema.safeParse({ ...readyCheck(), extra: true }).success).toBe(false);
  });

  it("bounds the reproduce request", () => {
    const ok = { protocol: 1, leaseOwner: "worker:a", rowVersion: 1, deadlineMs: 60_000 };
    expect(RepairReproduceRequestSchema.safeParse(ok).success).toBe(true);
    expect(RepairReproduceRequestSchema.safeParse({ ...ok, protocol: 2 }).success).toBe(false);
    expect(
      RepairReproduceRequestSchema.safeParse({ ...ok, deadlineMs: 2 * 60 * 60 * 1000 }).success,
    ).toBe(false);
  });

  it("requires the answer to name its attempt, project, lease and evidence", () => {
    const answer = {
      protocol: 1,
      attemptId: "att_1",
      projectId: "proj_1",
      leaseOwner: "worker:a",
      rowVersion: 1,
      outcome: "reproduced",
      reason: null,
      detail: "",
      evidence: { reproduction_run: null, reproduction_cases: null, reproduction_output: null },
    };
    expect(RepairReproduceAnswerSchema.safeParse(answer).success).toBe(true);
    const { leaseOwner: _l, ...noLease } = answer;
    expect(RepairReproduceAnswerSchema.safeParse(noLease).success).toBe(false);
    expect(RepairReproduceAnswerSchema.safeParse({ ...answer, outcome: "verified" }).success).toBe(
      false,
    );
  });

  it("treats an agent as capable only at this protocol with the operation", () => {
    const caps = {
      repair: {
        protocol: 1,
        operations: ["check", "reproduce"],
        harnessVersions: ["1"],
        toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
        sandboxNode: "24.23.0",
        future: "ignored",
      },
    };
    expect(agentSupportsRepair(caps, "reproduce")).toBe(true);
    expect(agentSupportsRepair(caps, "verify")).toBe(false);
    expect(agentSupportsRepair({ repair: { ...caps.repair, protocol: 2 } }, "reproduce")).toBe(
      false,
    );
    expect(agentSupportsRepair({ error: "not found" }, "reproduce")).toBe(false);
  });

  it("reads the agent's toolchain versions as an attempt's input pins them, prereleases included", () => {
    const toolchain = { cli: "0.11.0-rc.1", sdk: "0.9.0-beta.2", tsx: "4.21.0" };
    const caps = {
      repair: {
        protocol: 1,
        operations: ["check", "reproduce"],
        harnessVersions: ["1"],
        toolchain,
        sandboxNode: "24.23.0",
      },
    };
    expect(agentSupportsRepair(caps, "reproduce")).toBe(true);
    const input = validInput();
    input.recipe.toolchain = toolchain;
    expect(RepairAttemptInputV1Schema.safeParse(input).success).toBe(true);
    for (const range of ["^0.11.0", "latest", "0.11"]) {
      const ranged = { repair: { ...caps.repair, toolchain: { ...toolchain, cli: range } } };
      expect(agentSupportsRepair(ranged, "reproduce")).toBe(false);
    }
  });

  it("validates the answer's ids, digests and row version with the attempt store's own rules", () => {
    const answer = {
      protocol: 1,
      attemptId: "att_1",
      projectId: "proj_1",
      leaseOwner: "worker:1",
      rowVersion: 1,
      outcome: "blocked",
      reason: "task_error",
      detail: "",
      evidence: { reproduction_run: null, reproduction_cases: null, reproduction_output: null },
    };
    expect(RepairReproduceAnswerSchema.safeParse(answer).success).toBe(true);
    for (const bad of [
      { attemptId: ".." },
      { projectId: "has space" },
      { rowVersion: 2_147_483_648 },
      {
        evidence: {
          ...answer.evidence,
          reproduction_run: { sha256: "A".repeat(64), sizeBytes: 1 },
        },
      },
    ]) {
      expect(RepairReproduceAnswerSchema.safeParse({ ...answer, ...bad }).success).toBe(false);
    }
  });
});
