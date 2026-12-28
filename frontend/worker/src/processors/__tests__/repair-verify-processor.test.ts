/**
 * The verification processor against an in-memory attempt store and a fake agent:
 * the lease claim from `reproduced`, the agent call, and the verdict the worker
 * judges again from the retained files before it records `verified`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REPAIR_HARNESS_SCORER,
  RepairEvidenceError,
  repairVerificationSeal,
  type RepairEvidenceKind,
  type SealedReceipt,
} from "@traceroot/core/repair-attempts";
import { processRepairVerification, type VerificationDeps } from "../repair-verify-processor.js";
import { runRepairDispatchTick } from "../../repairs/dispatch.js";
import {
  CASE_BYTES,
  FakeStore,
  inputFor,
  ORIGINAL,
  runFiles,
  sha256,
} from "../../repairs/__tests__/fake-store.js";

const ENV = {
  REPAIR_ATTEMPTS_ENABLED: "true",
  REPAIR_ATTEMPTS_PROJECT_IDS: "proj_1",
  INTERNAL_API_SECRET: "worker-test-secret-0123456789abcdef",
};
const AGENT = "http://agent.test";
const CAPS = {
  repair: {
    protocol: 1,
    operations: ["check", "reproduce", "verify"],
    harnessVersions: ["1"],
    toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
    sandboxNode: "24.23.0",
  },
};
const enc = (value: unknown) =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

// The healthy dataset's reviewed baseline, and a gate run over the same cases.
const HEALTHY = [
  { case_id: "faq-shipping", input: { q: "shipping?" }, expected: { tool: "faq.search" } },
  { case_id: "order-status", input: { q: "where?" }, expected: { tool: "orders.get" } },
];
const caseLine = (c: (typeof HEALTHY)[number], value: unknown = true) => ({
  schema_version: "1",
  case_id: c.case_id,
  status: "not_scored",
  input: c.input,
  output: c.expected,
  expected: c.expected,
  scores: [
    { scorer_name: REPAIR_HARNESS_SCORER, scorer_version: "1", value, passed: value === true },
  ],
  scorer_errors: [],
  task_error: null,
});
const jsonl = (lines: unknown[]) => enc(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
const BASELINE_CASES = jsonl(HEALTHY.map((c) => caseLine(c)));
const GATE_RUN = enc({
  schema_version: "1",
  kind: "eval_run",
  status: "completed",
  run_mode: "full",
  is_final: true,
  artifact: { payloads: "complete" },
  counts: { cases: HEALTHY.length },
  cases: HEALTHY.map((c) => ({ case_id: c.case_id })),
});
const gateDocument = (outcome = "ok", decision = "pass", reasons: unknown[] = []) =>
  enc({
    schema_version: 1,
    outcome,
    runs: [{ local_run_id: "run_new", path: ".traceroot/eval/runs/run_new.json" }],
    gate: { decision, reasons, failing: [], required: [], notes: [] },
  });

const INPUT = {
  ...inputFor(),
  reviewedBaseline: { ...inputFor().reviewedBaseline, casesSha256: sha256(BASELINE_CASES) },
};
const INPUT_SHA = "9".repeat(64);

type Retained = { body: Uint8Array; exitCode: number | null };
/** What a verifying agent retains, by kind; tests change one file to forge a proof. */
function retained(over: Partial<Record<string, Retained>> = {}): Record<string, Retained> {
  const verification = runFiles(true);
  return {
    controller_transcript: { body: enc('{"role":"user"}\n'), exitCode: null },
    candidate_manifest: { body: enc({ version: 1 }), exitCode: null },
    candidate_diff: { body: enc("--- a/src/router.mjs\n"), exitCode: null },
    verification_run: { body: verification.run, exitCode: null },
    verification_cases: { body: verification.cases, exitCode: null },
    verification_output: { body: enc("{}"), exitCode: 0 },
    gate_run: { body: GATE_RUN, exitCode: null },
    gate_cases: { body: jsonl(HEALTHY.map((c) => caseLine(c))), exitCode: null },
    gate_output: { body: gateDocument(), exitCode: 0 },
    ...over,
  };
}

const SEALED = [
  "candidate_manifest",
  "verification_run",
  "verification_cases",
  "verification_output",
  "gate_run",
  "gate_cases",
  "gate_output",
] as const;
function sealOf(files: Record<string, Retained>) {
  const receipts = Object.fromEntries(
    SEALED.map((kind) => [
      kind,
      {
        sha256: sha256(files[kind].body),
        sizeBytes: files[kind].body.length,
        exitCode: files[kind].exitCode,
      },
    ]),
  ) as Record<(typeof SEALED)[number], SealedReceipt>;
  return repairVerificationSeal({
    attemptId: "att_1",
    baseSha: INPUT.repository.baseSha,
    inputSha256: INPUT_SHA,
    receipts,
    verdicts: { original: "passed", healthy: "passed" },
  });
}

let store: FakeStore;
let evidence: Map<RepairEvidenceKind, Uint8Array>;
let calls: Array<{ url: string; body: unknown }>;
let capabilities: () => Response;
let agent: (
  request: { leaseOwner: string; rowVersion: number },
  signal: AbortSignal,
) => Promise<Response>;
let owners: number;

/** The agent retains `files` (as the evidence store would) and answers verified. */
function answer(
  request: { leaseOwner: string; rowVersion: number },
  files = retained(),
  over: Record<string, unknown> = {},
): Response {
  const attempt = store.get();
  for (const [kind, file] of Object.entries(files)) {
    evidence.set(kind as RepairEvidenceKind, file.body);
    attempt.receipts.push({
      kind,
      sha256: sha256(file.body),
      sizeBytes: file.body.length,
      exitCode: file.exitCode,
      expiredAt: null,
    });
  }
  return Response.json({
    protocol: 1,
    attemptId: "att_1",
    projectId: "proj_1",
    leaseOwner: request.leaseOwner,
    rowVersion: request.rowVersion,
    outcome: "verified",
    reason: null,
    detail: "The candidate is verified",
    seal: sealOf(files),
    evidence: Object.fromEntries(
      Object.entries(files).map(([kind, f]) => [
        kind,
        { sha256: sha256(f.body), sizeBytes: f.body.length },
      ]),
    ),
    ...over,
  });
}

function deps(over: Partial<VerificationDeps> = {}): VerificationDeps {
  return {
    db: store.db as never,
    claim: store.claim as never,
    transition: store.transition as never,
    renew: store.renew as never,
    cancelRequested: store.cancelRequested as never,
    readEvidence: async ({ kind, sha256: digest }) => {
      const bytes = evidence.get(kind);
      if (!bytes) throw new RepairEvidenceError(404, "missing");
      if (sha256(bytes) !== digest) throw new RepairEvidenceError(409, "digest");
      return bytes;
    },
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });
      if (url.endsWith("/api/v1/repair/capabilities")) return capabilities();
      return agent(body, init!.signal!);
    }) as typeof fetch,
    agentUrl: AGENT,
    env: { ...ENV },
    now: () => store.now,
    owner: () => `worker:test:${++owners}`,
    timeoutMs: 60_000,
    leaseTtlMs: 120_000,
    renewEveryMs: 20,
    ...over,
  };
}

const JOB = { attemptId: "att_1", projectId: "proj_1" };
const verifyCalls = () => calls.filter((c) => c.url.endsWith("/verify"));
const reproduced = (over: Parameters<FakeStore["add"]>[0] = {}) =>
  store.add({
    state: "reproduced",
    rowVersion: 3,
    input: INPUT,
    inputSha256: INPUT_SHA,
    receipts: [{ kind: "original_case", sha256: sha256(CASE_BYTES), expiredAt: null }],
    ...over,
  });

beforeEach(() => {
  vi.stubEnv("INTERNAL_API_SECRET", ENV.INTERNAL_API_SECRET);
  store = new FakeStore();
  reproduced();
  evidence = new Map<RepairEvidenceKind, Uint8Array>([
    ["original_case", CASE_BYTES],
    ["baseline_cases", BASELINE_CASES],
  ]);
  calls = [];
  owners = 0;
  capabilities = () => Response.json(CAPS);
  agent = async (request) => answer(request);
});
afterEach(() => vi.unstubAllEnvs());

describe("a verification job", () => {
  it("claims verifying from reproduced, calls the agent, and records verified", async () => {
    const run = await processRepairVerification(JOB, deps());
    expect(run).toEqual({ status: "finished", state: "verified", reason: null });
    expect(store.get()).toMatchObject({ state: "verified", leaseOwner: null, rowVersion: 5 });
    const [call] = verifyCalls();
    expect(call.url).toBe(`${AGENT}/api/v1/projects/proj_1/repair-attempts/att_1/verify`);
    expect(call.body).toEqual({
      protocol: 1,
      leaseOwner: "worker:test:1",
      rowVersion: 4,
      deadlineMs: 60_000,
    });
  });

  it("records the agent's blocked reason", async () => {
    agent = async (request) =>
      Response.json({
        protocol: 1,
        attemptId: "att_1",
        projectId: "proj_1",
        leaseOwner: request.leaseOwner,
        rowVersion: request.rowVersion,
        outcome: "blocked",
        reason: "gate_regressed",
        detail: "",
        seal: null,
        evidence: Object.fromEntries(Object.keys(retained()).map((kind) => [kind, null])),
      });
    expect(await processRepairVerification(JOB, deps())).toEqual({
      status: "finished",
      state: "blocked",
      reason: "gate_regressed",
    });
  });

  it.each([
    [
      "the original case still fails",
      { verification_run: { body: runFiles(false).run, exitCode: null } },
    ],
    [
      "the gate regressed",
      {
        gate_output: {
          body: gateDocument("regressed", "fail", [
            { effect: "failed", code: "failing_checks", message: "" },
          ]),
          exitCode: 18,
        },
      },
    ],
    [
      "the gate's exit code says regressed under a passing document",
      { gate_output: { body: gateDocument(), exitCode: 18 } },
    ],
    [
      "a healthy case dropped from the gate run",
      { gate_cases: { body: jsonl([caseLine(HEALTHY[0])]), exitCode: null } },
    ],
    [
      "a healthy case that fails",
      {
        gate_cases: {
          body: jsonl([caseLine(HEALTHY[0]), caseLine(HEALTHY[1], false)]),
          exitCode: null,
        },
      },
    ],
  ])("refuses a verified answer when %s", async (_label, over) => {
    agent = async (request) => answer(request, retained(over));
    expect(await processRepairVerification(JOB, deps())).toEqual({
      status: "finished",
      state: "blocked",
      reason: "proof_mismatch",
    });
  });

  it("refuses a seal the retained receipts do not give", async () => {
    agent = async (request) => answer(request, retained(), { seal: "0".repeat(64) });
    expect(await processRepairVerification(JOB, deps())).toMatchObject({
      state: "blocked",
      reason: "seal_mismatch",
    });
  });

  it("refuses an answer that names files the attempt does not hold", async () => {
    agent = async (request) => {
      const res = await answer(request).json();
      res.evidence.gate_run = { sha256: "a".repeat(64), sizeBytes: 3 };
      return Response.json(res);
    };
    expect(await processRepairVerification(JOB, deps())).toMatchObject({
      state: "blocked",
      reason: "proof_missing",
    });
  });

  it("refuses an answer for another lease or row version", async () => {
    agent = async (request) => answer(request, retained(), { leaseOwner: "worker:other" });
    expect(await processRepairVerification(JOB, deps())).toMatchObject({
      reason: "agent_answer_mismatch",
    });
    reproduced();
    agent = async (request) => answer(request, retained(), { rowVersion: request.rowVersion + 1 });
    expect(await processRepairVerification(JOB, deps())).toMatchObject({
      reason: "agent_answer_mismatch",
    });
  });

  it("stops and applies nothing when it loses the lease mid-run", async () => {
    agent = (_request, signal) =>
      new Promise((_resolve, reject) => {
        store.get().leaseOwner = "worker:thief";
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    expect(await processRepairVerification(JOB, deps())).toEqual({ status: "lease_lost" });
    expect(store.get()).toMatchObject({ state: "verifying", leaseOwner: "worker:thief" });
  });

  it("stops the agent call and blocks as cancelled when a member cancels", async () => {
    let aborted = false;
    agent = (_request, signal) =>
      new Promise((_resolve, reject) => {
        store.get().cancelRequestedAt = store.now;
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(signal.reason);
        });
      });
    expect(await processRepairVerification(JOB, deps())).toEqual({
      status: "finished",
      state: "blocked",
      reason: "cancelled",
    });
    expect(aborted).toBe(true);
  });

  it("blocks as cancelled when a member cancels after the answer came", async () => {
    agent = async (request) => {
      const res = answer(request);
      store.get().cancelRequestedAt = store.now;
      return res;
    };
    expect(await processRepairVerification(JOB, deps({ renewEveryMs: 60_000 }))).toMatchObject({
      state: "blocked",
      reason: "cancelled",
    });
  });

  it("blocks on the agent call's own deadline and on an unreachable agent", async () => {
    agent = async () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    expect(await processRepairVerification(JOB, deps())).toMatchObject({ reason: "deadline" });
    reproduced();
    agent = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await processRepairVerification(JOB, deps())).toMatchObject({
      reason: "agent_unreachable",
    });
  });

  it("is interrupted by a later tick when the worker dies holding the lease", async () => {
    agent = () => new Promise(() => {});
    void processRepairVerification(JOB, deps({ renewEveryMs: 60_000 }));
    await vi.waitFor(() => expect(store.get().state).toBe("verifying"));
    const later = new Date(store.now.getTime() + 10 * 60_000);
    const result = await runRepairDispatchTick(later, {
      db: store.db as never,
      queue: () => ({ add: vi.fn() }),
      env: ENV,
      listExpired: store.listExpired as never,
      interrupt: store.interrupt as never,
      transition: store.transition as never,
    });
    expect(result.interrupted).toBe(1);
    expect(store.get()).toMatchObject({ state: "interrupted", stateReason: "lease_expired" });
  });
});

describe("before the verification lease is claimed", () => {
  it("runs once when two workers take the same attempt", async () => {
    const [a, b] = await Promise.all([
      processRepairVerification(JOB, deps()),
      processRepairVerification(JOB, deps()),
    ]);
    expect([a.status, b.status].sort()).toEqual(["finished", "taken"]);
    expect(verifyCalls()).toHaveLength(1);
  });

  it.each(["pending", "reproducing", "verifying", "verified", "blocked"])(
    "skips an attempt in %s",
    async (state) => {
      reproduced({ state });
      expect(await processRepairVerification(JOB, deps())).toEqual({ status: "skipped" });
      expect(calls).toHaveLength(0);
    },
  );

  it("leaves the attempt reproduced when the project is out of the rollout", async () => {
    expect(
      await processRepairVerification(JOB, deps({ env: { REPAIR_ATTEMPTS_ENABLED: "true" } })),
    ).toEqual({ status: "skipped" });
    expect(store.get().state).toBe("reproduced");
  });

  it("blocks when the agent cannot verify, and stays reproduced when it is unreachable", async () => {
    capabilities = () => Response.json({ repair: { ...CAPS.repair, operations: ["reproduce"] } });
    expect(await processRepairVerification(JOB, deps())).toEqual({
      status: "blocked_before_claim",
      reason: "agent_unsupported",
    });
    reproduced();
    capabilities = () => {
      throw new TypeError("fetch failed");
    };
    await expect(processRepairVerification(JOB, deps())).rejects.toThrow("fetch failed");
    expect(store.get().state).toBe("reproduced");
  });

  it("blocks an attempt whose evidence has expired", async () => {
    reproduced({ evidenceExpiredAt: store.now });
    expect(await processRepairVerification(JOB, deps())).toEqual({
      status: "blocked_before_claim",
      reason: "evidence_expired",
    });
  });

  it("blocks an input version it cannot read", async () => {
    reproduced({ inputVersion: 99 });
    expect(await processRepairVerification(JOB, deps())).toMatchObject({
      reason: "input_unsupported",
    });
  });
});

describe("dispatching verifications", () => {
  function tick(env: Record<string, string>) {
    const reproduceQueue = { add: vi.fn(async () => undefined) };
    const verifyQueue = { add: vi.fn(async () => undefined) };
    return {
      reproduceQueue,
      verifyQueue,
      run: runRepairDispatchTick(store.now, {
        db: store.db as never,
        queue: () => reproduceQueue,
        verifyQueue: () => verifyQueue,
        env,
        listExpired: store.listExpired as never,
        interrupt: store.interrupt as never,
        transition: store.transition as never,
      }),
    };
  }

  it("enqueues each reproduced attempt once, by attempt, for projects in the rollout", async () => {
    store.add({ id: "att_2", projectId: "proj_2", state: "reproduced", input: ORIGINAL as never });
    const t = tick(ENV);
    expect(await t.run).toMatchObject({ enqueued: 1 });
    expect(t.verifyQueue.add).toHaveBeenCalledTimes(1);
    expect(t.verifyQueue.add).toHaveBeenCalledWith(
      "repair-verify",
      { attemptId: "att_1", projectId: "proj_1" },
      expect.objectContaining({ jobId: "repair-verify-att_1", attempts: 1 }),
    );
    expect(t.reproduceQueue.add).not.toHaveBeenCalled();
  });

  it("enqueues nothing while repairs are off, and reads no reproduced attempt", async () => {
    const t = tick({});
    await t.run;
    expect(t.verifyQueue.add).not.toHaveBeenCalled();
    expect(store.get().state).toBe("reproduced");
    expect(store.rowsRead).toBe(0);
  });

  it("reads only the rollout's reproduced attempts, however many other projects have older ones", async () => {
    for (let n = 0; n < 250; n += 1) {
      store.add({
        id: `att_out_${n}`,
        projectId: `proj_out_${n}`,
        state: "reproduced",
        createTime: new Date(store.now.getTime() - 600_000 + n),
      });
    }
    const t = tick(ENV);
    await t.run;
    expect(t.verifyQueue.add).toHaveBeenCalledTimes(1);
    expect(t.verifyQueue.add).toHaveBeenCalledWith(
      "repair-verify",
      { attemptId: "att_1", projectId: "proj_1" },
      expect.objectContaining({ jobId: "repair-verify-att_1" }),
    );
    // proj_1 in the project list, then its one attempt.
    expect(store.rowsRead).toBe(2);
  });
});
