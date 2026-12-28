/**
 * The reproduction processor against an in-memory attempt store and a fake agent
 * service: it claims before any side effect, holds the lease, applies only answers
 * tied to its own claim and confirmed by the retained run files, and stops on a
 * cancel, a rollout switch-off or a lost lease.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepairEvidenceError, type RepairEvidenceKind } from "@traceroot/core/repair-attempts";
import { processRepairReproduction, type ReproductionDeps } from "../repair-reproduce-processor.js";
import { runRepairDispatchTick } from "../../repairs/dispatch.js";
import { CASE_BYTES, FakeStore, runFiles, sha256 } from "../../repairs/__tests__/fake-store.js";

const ENV = {
  REPAIR_ATTEMPTS_ENABLED: "true",
  REPAIR_ATTEMPTS_PROJECT_IDS: "proj_1",
  INTERNAL_API_SECRET: "worker-test-secret-0123456789abcdef",
};
const AGENT = "http://agent.test";
const CAPS = {
  repair: {
    protocol: 1,
    operations: ["check", "reproduce"],
    harnessVersions: ["1"],
    toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
    sandboxNode: "24.23.0",
  },
};

type AgentAnswer = (
  request: { leaseOwner: string; rowVersion: number },
  signal: AbortSignal,
) => Promise<Response>;

let store: FakeStore;
let evidence: Map<RepairEvidenceKind, Uint8Array>;
let calls: Array<{ url: string; body: unknown; headers: Headers }>;
let capabilities: () => Response;
let agent: AgentAnswer;
let owners: number;

function answer(
  request: { leaseOwner: string; rowVersion: number },
  outcome: "reproduced" | "not_reproduced" | "blocked",
  over: Record<string, unknown> = {},
  value: unknown = outcome === "not_reproduced",
): Response {
  const files = runFiles(value);
  evidence.set("reproduction_run", files.run);
  evidence.set("reproduction_cases", files.cases);
  return Response.json({
    protocol: 1,
    attemptId: "att_1",
    projectId: "proj_1",
    leaseOwner: request.leaseOwner,
    rowVersion: request.rowVersion,
    outcome,
    reason:
      outcome === "blocked"
        ? "task_error"
        : outcome === "not_reproduced"
          ? "original_case_passed"
          : null,
    detail: "",
    evidence: {
      reproduction_run: { sha256: sha256(files.run), sizeBytes: files.run.length },
      reproduction_cases: { sha256: sha256(files.cases), sizeBytes: files.cases.length },
      reproduction_output: { sha256: "c".repeat(64), sizeBytes: 3 },
    },
    ...over,
  });
}

function deps(over: Partial<ReproductionDeps> = {}): ReproductionDeps {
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
      calls.push({ url, body, headers: new Headers(init?.headers) });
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

const reproduceCalls = () => calls.filter((c) => c.url.endsWith("/reproduce"));

beforeEach(() => {
  vi.stubEnv("INTERNAL_API_SECRET", ENV.INTERNAL_API_SECRET);
  store = new FakeStore();
  store.add();
  evidence = new Map([["original_case", CASE_BYTES]]);
  calls = [];
  owners = 0;
  capabilities = () => Response.json(CAPS);
  agent = async (request) => answer(request, "reproduced");
});
afterEach(() => vi.unstubAllEnvs());

describe("a reproduction job", () => {
  it("claims the lease, calls the agent as the platform, and records reproduced", async () => {
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps(),
    );
    expect(run).toEqual({ status: "finished", state: "reproduced", reason: null });
    expect(store.get()).toMatchObject({ state: "reproduced", leaseOwner: null, rowVersion: 2 });
    const [call] = reproduceCalls();
    expect(call.url).toBe(`${AGENT}/api/v1/projects/proj_1/repair-attempts/att_1/reproduce`);
    expect(call.body).toEqual({
      protocol: 1,
      leaseOwner: "worker:test:1",
      rowVersion: 1,
      deadlineMs: 60_000,
    });
    expect(call.headers.get("x-agent-system-call")).toBe("1");
    expect(call.headers.get("x-internal-secret")).toBe(ENV.INTERNAL_API_SECRET);
  });

  it("records not reproduced when the retained run says the case passes", async () => {
    agent = async (request) => answer(request, "not_reproduced");
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps(),
    );
    expect(run).toEqual({
      status: "finished",
      state: "not_reproduced",
      reason: "original_case_passed",
    });
  });

  it("records the agent's blocked reason", async () => {
    agent = async (request) => answer(request, "blocked");
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps(),
    );
    expect(run).toEqual({ status: "finished", state: "blocked", reason: "task_error" });
  });

  it("refuses a forged verdict the retained files contradict", async () => {
    // Claims reproduced, but the retained case scored true.
    agent = async (request) => answer(request, "reproduced", {}, true);
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps(),
    );
    expect(run).toEqual({ status: "finished", state: "blocked", reason: "proof_mismatch" });
  });

  it("refuses a verdict whose retained files are a non-boolean score", async () => {
    agent = async (request) => answer(request, "reproduced", {}, null);
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps(),
    );
    expect(run).toMatchObject({ state: "blocked", reason: "proof_mismatch" });
  });

  it.each([
    ["another project", { projectId: "proj_2" }],
    ["another attempt", { attemptId: "att_2" }],
    ["another lease owner", { leaseOwner: "worker:someone-else" }],
    ["another row version", { rowVersion: 7 }],
  ])("refuses an answer for %s", async (_label, over) => {
    agent = async (request) => answer(request, "reproduced", over);
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps(),
    );
    expect(run).toEqual({ status: "finished", state: "blocked", reason: "agent_answer_mismatch" });
  });

  it("refuses an answer it cannot read, and a refused request", async () => {
    agent = async () => Response.json({ outcome: "reproduced" });
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).toMatchObject({
      reason: "agent_answer_invalid",
    });
    store.add();
    agent = async () => Response.json({ error: "lease" }, { status: 409 });
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).toMatchObject({
      reason: "agent_refused",
    });
  });

  it("applies nothing from an answer that arrives after its lease was lost", async () => {
    agent = async (request) => {
      // The lease ran out meanwhile and the dispatch tick interrupted the attempt.
      store.get().leaseExpiresAt = new Date(store.now.getTime() - 1);
      await store.interrupt(null, { attemptId: "att_1" });
      return answer(request, "reproduced");
    };
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps({ renewEveryMs: 60_000 }),
    );
    expect(run).toEqual({ status: "stale" });
    expect(store.get()).toMatchObject({ state: "interrupted", stateReason: "lease_expired" });
  });

  it("stops and applies nothing when it loses the lease mid-run", async () => {
    agent = (_request, signal) =>
      new Promise((_resolve, reject) => {
        store.get().leaseOwner = "worker:other";
        signal.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")));
      });
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps(),
    );
    expect(run).toEqual({ status: "lease_lost" });
  });

  it("stops the agent call and blocks as cancelled when a member cancels", async () => {
    let aborted = false;
    agent = (_request, signal) =>
      new Promise((_resolve, reject) => {
        store.get().cancelRequestedAt = new Date();
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("stopped", "AbortError"));
        });
      });
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps(),
    );
    expect(aborted).toBe(true);
    expect(run).toEqual({ status: "finished", state: "blocked", reason: "cancelled" });
  });

  it("blocks as cancelled when a member cancels after its last lease watch", async () => {
    agent = async (request) => {
      // The cancel lands while the agent is finishing, after the last watch ran.
      store.get().cancelRequestedAt = new Date();
      return answer(request, "reproduced");
    };
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps({ renewEveryMs: 60_000 }),
    );
    expect(run).toEqual({ status: "finished", state: "blocked", reason: "cancelled" });
    expect(store.get()).toMatchObject({ state: "blocked", stateReason: "cancelled" });
  });

  it.each([
    ["evidence_expired", false],
    ["cancelled", true],
  ])("ends as %s when the sweep expires its evidence mid-run", async (reason, cancel) => {
    agent = async (request) => {
      // As the sweep does: the mark and a new row version, with the lease left alone.
      store.get().evidenceExpiredAt = store.now;
      store.get().rowVersion += 1;
      if (cancel) store.get().cancelRequestedAt = new Date();
      return answer(request, "reproduced");
    };
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps({ renewEveryMs: 60_000 }),
    );
    expect(run).toEqual({ status: "finished", state: "blocked", reason });
    expect(store.get()).toMatchObject({ state: "blocked", stateReason: reason });
  });

  it("applies nothing when the attempt changed under it in any other way", async () => {
    agent = async (request) => {
      store.get().rowVersion += 1;
      return answer(request, "reproduced");
    };
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps({ renewEveryMs: 60_000 }),
    );
    expect(run).toEqual({ status: "stale" });
    expect(store.get().state).toBe("reproducing");
  });

  it("reports the reason stored when the agent blocks an attempt a member cancelled", async () => {
    agent = async (request) => {
      store.get().cancelRequestedAt = new Date();
      return answer(request, "blocked");
    };
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps({ renewEveryMs: 60_000 }),
    );
    expect(run).toEqual({ status: "finished", state: "blocked", reason: "cancelled" });
  });

  it("stops and applies nothing once its lease runs out without a renewal", async () => {
    let aborted = false;
    let renewals = 0;
    agent = (_request, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("stopped", "AbortError"));
        });
      });
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps({
        renew: (async (...args: Parameters<FakeStore["renew"]>) => {
          renewals += 1;
          if (renewals === 1) return store.renew(...args);
          // The store is unreachable from here on, and time passes the lease.
          store.now = new Date(store.now.getTime() + 121_000);
          throw new Error("connection refused");
        }) as never,
      }),
    );
    expect(aborted).toBe(true);
    expect(run).toEqual({ status: "lease_lost" });
  });

  it("keeps running through a failed renewal while its lease still holds", async () => {
    let renewals = 0;
    agent = async (request) => {
      // Two watches run during the call; the second renewal fails.
      await new Promise((resolve) => setTimeout(resolve, 60));
      return answer(request, "reproduced");
    };
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps({
        renew: (async (...args: Parameters<FakeStore["renew"]>) => {
          renewals += 1;
          if (renewals === 2) throw new Error("connection reset");
          return store.renew(...args);
        }) as never,
      }),
    );
    expect(renewals).toBeGreaterThanOrEqual(2);
    expect(run).toEqual({ status: "finished", state: "reproduced", reason: null });
  });

  it("stops and blocks when the project leaves the rollout mid-run", async () => {
    const env = { ...ENV };
    agent = (_request, signal) =>
      new Promise((_resolve, reject) => {
        env.REPAIR_ATTEMPTS_PROJECT_IDS = "";
        signal.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")));
      });
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps({ env }),
    );
    expect(run).toEqual({ status: "finished", state: "blocked", reason: "repairs_disabled" });
  });

  it("blocks when the project leaves the rollout while the answer is being checked", async () => {
    const env = { ...ENV };
    agent = async (request) => answer(request, "reproduced");
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps({
        env,
        readEvidence: (async (p: { kind: RepairEvidenceKind }) => {
          env.REPAIR_ATTEMPTS_ENABLED = "false";
          // Long enough for a lease watch to see the switch.
          await new Promise((resolve) => setTimeout(resolve, 60));
          return evidence.get(p.kind)!;
        }) as never,
      }),
    );
    expect(run).toEqual({ status: "finished", state: "blocked", reason: "repairs_disabled" });
  });

  it("blocks on the agent call's own deadline and on an unreachable agent", async () => {
    agent = async () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).toMatchObject({
      state: "blocked",
      reason: "deadline",
    });
    store.add();
    agent = async () => {
      throw new TypeError("fetch failed");
    };
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).toMatchObject({
      state: "blocked",
      reason: "agent_unreachable",
    });
  });
});

describe("before the lease is claimed", () => {
  it.each([
    ["an agent built before repairs", () => Response.json({ error: "not found" }, { status: 404 })],
    [
      "an agent at another protocol",
      () => Response.json({ repair: { ...CAPS.repair, protocol: 2 } }),
    ],
    [
      "an agent without reproduction",
      () => Response.json({ repair: { ...CAPS.repair, operations: ["check"] } }),
    ],
  ])("blocks for %s, never falling back to a session", async (_label, caps) => {
    capabilities = caps;
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps(),
    );
    expect(run).toEqual({ status: "blocked_before_claim", reason: "agent_unsupported" });
    expect(reproduceCalls()).toHaveLength(0);
    expect(store.get()).toMatchObject({ state: "blocked", leaseOwner: null });
  });

  it("leaves the attempt pending when the agent is unreachable, so a retry runs it", async () => {
    capabilities = () => {
      throw new TypeError("fetch failed");
    };
    await expect(
      processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).rejects.toThrow("fetch failed");
    expect(store.get()).toMatchObject({ state: "pending", rowVersion: 0 });
    capabilities = () => Response.json(CAPS);
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).toMatchObject({
      state: "reproduced",
    });
  });

  it("leaves the attempt pending when the agent's capabilities cannot be read", async () => {
    capabilities = () => new Response("<html>bad gateway</html>", { status: 200 });
    await expect(
      processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).rejects.toThrow();
    expect(store.get()).toMatchObject({ state: "pending", rowVersion: 0 });
  });

  it("runs once when two workers take the same attempt", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    agent = async (request) => {
      await gate;
      return answer(request, "reproduced");
    };
    const first = processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps());
    const second = processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps());
    await vi.waitFor(() => expect(reproduceCalls()).toHaveLength(1));
    const results = [await Promise.race([first, second])];
    release();
    results.push(...(await Promise.all([first, second])));
    expect(results.filter((r) => r.status === "finished")).toHaveLength(1);
    expect(reproduceCalls()).toHaveLength(1);
    expect(store.get().state).toBe("reproduced");
  });

  it("skips an attempt that is not pending, or another project's", async () => {
    store.get().state = "reproduced";
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).toEqual({
      status: "skipped",
    });
    store.get().state = "pending";
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_2" }, deps()),
    ).toEqual({
      status: "skipped",
    });
    expect(calls).toHaveLength(0);
  });

  it("blocks when the project left the rollout, without claiming", async () => {
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps({ env: { ...ENV, REPAIR_ATTEMPTS_ENABLED: "false" } }),
    );
    expect(run).toEqual({ status: "blocked_before_claim", reason: "repairs_disabled" });
    expect(calls).toHaveLength(0);
  });

  it("blocks an attempt nobody is attending any more", async () => {
    store.get().createTime = new Date(store.now.getTime() - 31 * 60_000);
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).toEqual({
      status: "blocked_before_claim",
      reason: "dispatch_expired",
    });
  });

  it("blocks an attempt whose evidence has expired, so no later tick enqueues it again", async () => {
    store.get().evidenceExpiredAt = store.now;
    const add = vi.fn(async () => undefined);
    const tick = () =>
      runRepairDispatchTick(store.now, {
        db: store.db as never,
        queue: () => ({ add }),
        env: { ...ENV },
        listExpired: store.listExpired as never,
        interrupt: store.interrupt as never,
        transition: store.transition as never,
      });
    expect((await tick()).enqueued).toBe(1);
    const run = await processRepairReproduction(
      { attemptId: "att_1", projectId: "proj_1" },
      deps(),
    );
    expect(run).toEqual({ status: "blocked_before_claim", reason: "evidence_expired" });
    expect(store.get()).toMatchObject({ state: "blocked", stateReason: "evidence_expired" });
    expect(reproduceCalls()).toHaveLength(0);
    expect(await tick()).toEqual({ enqueued: 0, blocked: 0, interrupted: 0, presented: 0 });
  });

  it("waits briefly for the original case, then blocks without it", async () => {
    store.get().receipts = [];
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).toEqual({
      status: "waiting",
    });
    expect(store.get().state).toBe("pending");
    store.get().createTime = new Date(store.now.getTime() - 3 * 60_000);
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).toEqual({
      status: "blocked_before_claim",
      reason: "original_case_missing",
    });
  });

  it("blocks an input version it cannot read", async () => {
    store.get().inputVersion = 2;
    expect(
      await processRepairReproduction({ attemptId: "att_1", projectId: "proj_1" }, deps()),
    ).toEqual({
      status: "blocked_before_claim",
      reason: "input_unsupported",
    });
  });
});
