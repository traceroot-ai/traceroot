/**
 * The reproduction's own guards, with the attempt runtime replaced by one that
 * answers a prepared harness run. Each run below would otherwise prove a
 * reproduction (its retained files show the original case scored `false`), so the
 * guard under test is the only reason it is blocked. reproduce.test.ts runs the
 * same code with a real sandbox stand-in and the released runner.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  originalCaseJsonl,
  repairInputFromCheck,
  RepairEvidenceError,
  type RepairAttemptInputV1,
  type RepairEvidenceKind,
  type RepairOriginalCase,
} from "@traceroot/core/repair-attempts";
import type { HostHarnessRun } from "../host-runner.js";
import {
  HARNESS_ALLOWLIST,
  TOOLCHAIN_LOCKFILE_SHA256,
  TOOLCHAIN_PINS,
} from "../harness-allowlist.js";
import { reproduceRepairAttempt, type EvidenceStore } from "../reproduce.js";
import { checkRepairStart } from "../start-check.js";
import { BRANCH, fakeGithub, ORIGINAL_CASE_FILE, OWNER, REPO, TOKEN } from "./fake-github.js";

const runtime = vi.hoisted(() => ({ withRepairRuntime: vi.fn() }));
vi.mock("../runtime.js", async (original) => ({
  ...(await original<typeof import("../runtime.js")>()),
  withRepairRuntime: runtime.withRepairRuntime,
}));

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const ORIGINAL: RepairOriginalCase = JSON.parse(readFileSync(ORIGINAL_CASE_FILE, "utf8"));
const CASE_BYTES = originalCaseJsonl(ORIGINAL);

class MemoryEvidence implements EvidenceStore {
  readonly objects = new Map<RepairEvidenceKind, Buffer>();
  async write(params: { kind: RepairEvidenceKind; body: Uint8Array }) {
    const body = Buffer.from(params.body);
    this.objects.set(params.kind, body);
    return { sha256: sha256(body), sizeBytes: body.length };
  }
  async read(params: { kind: RepairEvidenceKind; sha256: string }) {
    const body = this.objects.get(params.kind);
    if (!body || sha256(body) !== params.sha256) throw new RepairEvidenceError(404, "missing");
    return new Uint8Array(body);
  }
}

/** Run files in which the original case scored `false`: a reproduction, unless a guard says no. */
function failingRun(): Pick<HostHarnessRun, "runJson" | "casesJsonl"> {
  const score = { scorer_name: "repair_subset_match", scorer_version: "1", value: false };
  const line = {
    schema_version: "1",
    case_id: ORIGINAL.id,
    status: "not_scored",
    input: ORIGINAL.input,
    output: { tool: "refunds.lookup" },
    expected: ORIGINAL.expected,
    scores: [score],
    scorer_errors: [],
    task_error: null,
  };
  const run = {
    schema_version: "1",
    kind: "eval_run",
    status: "completed",
    run_mode: "full",
    is_final: true,
    scorers: [{ name: "repair_subset_match", version: "1" }],
    counts: { cases: 1, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 1 },
    artifact: { payloads: "complete" },
    cases: [{ case_id: ORIGINAL.id, scores: [score] }],
  };
  return {
    runJson: Buffer.from(JSON.stringify(run)),
    casesJsonl: Buffer.from(`${JSON.stringify(line)}\n`),
  };
}

function harnessRun(overrides: Partial<HostHarnessRun> = {}): HostHarnessRun {
  const files = failingRun();
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    cliJson: Buffer.from('{"schema_version":1,"outcome":"ok"}'),
    runJson: files.runJson,
    casesJsonl: files.casesJsonl,
    inputCasesSha256: sha256(CASE_BYTES),
    harness: { version: "1", sha256: HARNESS_ALLOWLIST["1"].sha256 },
    toolchain: {
      lockfileSha256: TOOLCHAIN_LOCKFILE_SHA256,
      versions: { ...TOOLCHAIN_PINS },
      node: "24.23.0",
    },
    ...overrides,
  };
}

let evidence: MemoryEvidence;
let github: ReturnType<typeof fakeGithub>;

beforeEach(() => {
  runtime.withRepairRuntime.mockReset();
  evidence = new MemoryEvidence();
  github = fakeGithub();
});

async function started(): Promise<RepairAttemptInputV1> {
  const check = await checkRepairStart(
    { repository: { owner: OWNER, name: REPO, baseRef: BRANCH }, baseSha: null, expect: null },
    { tokens: github.tokens, fetch: github.fetch },
  );
  if (check.status !== "ready") throw new Error(`${check.reason}: ${check.detail}`);
  await evidence.write({ kind: "original_case", body: CASE_BYTES });
  return repairInputFromCheck({
    source: { traceId: "trace-1", spanId: null, findingId: null, signalId: null },
    check,
    originalCase: ORIGINAL,
  });
}

function reproduce(
  input: RepairAttemptInputV1,
  signal?: AbortSignal,
  options: { deadlineMs?: number; fetch?: typeof fetch; evidence?: EvidenceStore } = {},
) {
  return reproduceRepairAttempt(
    { projectId: "proj_1", attemptId: "att_1", input },
    {
      check: { tokens: github.tokens, fetch: options.fetch ?? github.fetch },
      runtime: { source: { fetch: github.fetch, token: async () => TOKEN } },
      evidence: options.evidence ?? evidence,
    },
    { deadlineMs: options.deadlineMs ?? 60_000, signal },
  );
}

/** The fake GitHub, except that blob reads hang until their request is aborted. */
function stallingBlobs(): typeof fetch {
  return (async (input: string | URL, init?: RequestInit) => {
    if (!String(input).includes("/git/blobs/")) return github.fetch(input, init);
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
  }) as typeof fetch;
}

describe("the reproduction's guards on a finished harness run", () => {
  it("reproduces when nothing differs from the pins", async () => {
    runtime.withRepairRuntime.mockResolvedValue({
      status: "done",
      value: harnessRun(),
      receipts: {},
    });
    expect(await reproduce(await started())).toMatchObject({ outcome: "reproduced" });
  });

  it.each([
    [
      "the harness timed out",
      { timedOut: true, exitCode: null, signal: "SIGTERM" },
      "harness_timeout",
    ],
    ["the run was cancelled", { cancelled: true }, "cancelled"],
    ["the CLI exited non-zero", { exitCode: 2 }, "harness_error"],
    [
      "the host ran another harness",
      { harness: { version: "1", sha256: "f".repeat(64) } },
      "harness_changed",
    ],
    ["the host ran other cases", { inputCasesSha256: "e".repeat(64) }, "case_mismatch"],
    [
      "the host's CLI is not the pinned one",
      {
        toolchain: {
          lockfileSha256: TOOLCHAIN_LOCKFILE_SHA256,
          versions: { ...TOOLCHAIN_PINS, "traceroot-cli": "0.9.0" },
          node: "24.23.0",
        },
      },
      "toolchain_changed",
    ],
    [
      "the host's SDK is not the pinned one",
      {
        toolchain: {
          lockfileSha256: TOOLCHAIN_LOCKFILE_SHA256,
          versions: { ...TOOLCHAIN_PINS, "@traceroot-ai/traceroot": "0.8.4" },
          node: "24.23.0",
        },
      },
      "toolchain_changed",
    ],
    [
      "the host's toolchain was installed from another lockfile",
      {
        toolchain: {
          lockfileSha256: "0".repeat(64),
          versions: { ...TOOLCHAIN_PINS },
          node: "24.23.0",
        },
      },
      "toolchain_changed",
    ],
  ] as Array<[string, Partial<HostHarnessRun>, string]>)(
    "is blocked when %s, with the run still retained",
    async (_label, overrides, reason) => {
      runtime.withRepairRuntime.mockResolvedValue({
        status: "done",
        value: harnessRun(overrides),
        receipts: {},
      });
      const result = await reproduce(await started());
      expect(result).toMatchObject({ outcome: "blocked", reason });
      for (const kind of [
        "reproduction_run",
        "reproduction_cases",
        "reproduction_output",
      ] as const) {
        expect(evidence.objects.has(kind)).toBe(true);
        expect(result.evidence[kind]).toEqual({
          sha256: sha256(evidence.objects.get(kind)!),
          sizeBytes: evidence.objects.get(kind)!.length,
        });
      }
    },
  );
});

describe("a cancel that arrives before any sandbox exists", () => {
  it("is blocked as cancelled, retains nothing and never prepares a runtime", async () => {
    const input = await started();
    const stop = new AbortController();
    stop.abort("cancelled");
    expect(await reproduce(input, stop.signal)).toEqual({
      outcome: "blocked",
      reason: "cancelled",
      detail: expect.any(String),
      evidence: { reproduction_run: null, reproduction_cases: null, reproduction_output: null },
    });
    expect(runtime.withRepairRuntime).not.toHaveBeenCalled();
    expect([...evidence.objects.keys()]).toEqual(["original_case"]);
  });
});

describe("the deadline and a cancel during the re-check at the base", () => {
  it("ends a stalled GitHub read at once on a cancel", async () => {
    const input = await started();
    const stop = new AbortController();
    setTimeout(() => stop.abort("cancelled"), 50);
    const began = Date.now();
    expect(await reproduce(input, stop.signal, { fetch: stallingBlobs() })).toMatchObject({
      outcome: "blocked",
      reason: "cancelled",
    });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(runtime.withRepairRuntime).not.toHaveBeenCalled();
  });

  it.each(["write", "read"] as const)(
    "ends a stalled evidence %s before the run at once on a cancel",
    async (stalled) => {
      const input = await started();
      const stalling: EvidenceStore = {
        write: (params) => evidence.write(params),
        read: (params) => evidence.read(params),
        [stalled]: ({ signal }: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      };
      const stop = new AbortController();
      setTimeout(() => stop.abort("cancelled"), 50);
      expect(await reproduce(input, stop.signal, { evidence: stalling })).toMatchObject({
        outcome: "blocked",
        reason: "cancelled",
      });
      expect(runtime.withRepairRuntime).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["refusing the baseline copy", "write", 409, "evidence_unavailable"],
    ["missing the attempt for the baseline copy", "write", 404, "evidence_unavailable"],
    ["holding another original case", "read", 409, "original_case_missing"],
    ["holding no original case", "read", 404, "original_case_missing"],
  ] as const)("names the failing step for a store %s", async (_label, step, status, reason) => {
    const input = await started();
    const failing: EvidenceStore = {
      write: (params) => evidence.write(params),
      read: (params) => evidence.read(params),
      [step]: async () => {
        throw new RepairEvidenceError(status, "refused");
      },
    };
    expect(await reproduce(input, undefined, { evidence: failing })).toMatchObject({
      outcome: "blocked",
      reason,
    });
    expect(runtime.withRepairRuntime).not.toHaveBeenCalled();
  });

  it("counts the re-check against the deadline", async () => {
    const input = await started();
    const began = Date.now();
    expect(
      await reproduce(input, undefined, { deadlineMs: 200, fetch: stallingBlobs() }),
    ).toMatchObject({ outcome: "blocked", reason: "deadline" });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(runtime.withRepairRuntime).not.toHaveBeenCalled();
  });

  it("gives the runtime only what is left of the deadline", async () => {
    runtime.withRepairRuntime.mockResolvedValue({
      status: "done",
      value: harnessRun(),
      receipts: {},
    });
    await reproduce(await started(), undefined, { deadlineMs: 60_000 });
    const request = runtime.withRepairRuntime.mock.calls[0][0] as { deadlineMs: number };
    expect(request.deadlineMs).toBeGreaterThan(0);
    expect(request.deadlineMs).toBeLessThanOrEqual(60_000);
  });
});
