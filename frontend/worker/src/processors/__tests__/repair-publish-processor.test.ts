/**
 * The publication processor and its dispatch against an in-memory attempt store
 * and a fake agent: presenting a verified result for approval, claiming an
 * approved attempt, reclaiming a publication whose publisher went away (whatever
 * the rollout says), and applying only outcomes that are known. A write whose
 * outcome is unknown is never recorded as blocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobsOptions } from "bullmq";
import { REPAIR_PUBLISH_MAX_AGE_MS } from "@traceroot/core/repair-attempts";
import { processRepairPublication, type PublicationDeps } from "../repair-publish-processor.js";
import { runRepairDispatchTick, type DispatchDeps } from "../../repairs/dispatch.js";
import { repairPublishJobId, type RepairPublishJob } from "../../queues/repair-publish-queue.js";
import { FakeStore } from "../../repairs/__tests__/fake-store.js";

const ENV = {
  REPAIR_ATTEMPTS_ENABLED: "true",
  REPAIR_ATTEMPTS_PROJECT_IDS: "proj_1",
  INTERNAL_API_SECRET: "worker-test-secret-0123456789abcdef",
};
const CAPS = {
  repair: {
    protocol: 1,
    operations: ["check", "reproduce", "verify", "publish"],
    harnessVersions: ["1"],
    toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
    sandboxNode: "24.23.0",
  },
};
const COMMIT = "b".repeat(40);
const PUBLICATION = {
  version: 1,
  branch: "traceroot/repair/att_1",
  treeSha: "a".repeat(40),
  commitSha: COMMIT,
  ref: { name: "refs/heads/traceroot/repair/att_1", sha: COMMIT },
  pullRequest: {
    number: 1,
    url: "https://github.com/acme/support-agent/pull/1",
    headSha: COMMIT,
    baseRef: "main",
  },
  reconciled: [],
  updatedAt: "2026-12-10T12:00:00.000Z",
};

let store: FakeStore;
let calls: Array<{ url: string; body: Record<string, unknown> | undefined }>;
let capabilities: () => Response;
let agent: (request: Record<string, unknown>, signal: AbortSignal) => Promise<Response>;
let owners: number;

/** The agent answers for the request's own claim; `over` changes the answer. */
function answer(request: Record<string, unknown>, over: Record<string, unknown> = {}): Response {
  return Response.json({
    protocol: 1,
    attemptId: "att_1",
    projectId: "proj_1",
    leaseOwner: request.leaseOwner,
    rowVersion: request.rowVersion,
    outcome: "published",
    reason: null,
    detail: "Pull request #1 is open for review",
    publication: PUBLICATION,
    ...over,
  });
}

function deps(over: Partial<PublicationDeps> = {}): PublicationDeps {
  return {
    db: store.db as never,
    claim: store.claim as never,
    transition: store.transition as never,
    renew: store.renew as never,
    cancelRequested: store.cancelRequested as never,
    readEvidence: async () => new Uint8Array(),
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });
      if (url.endsWith("/api/v1/repair/capabilities")) return capabilities();
      return agent(body, init!.signal!);
    }) as typeof fetch,
    agentUrl: "http://agent.test",
    env: ENV,
    now: () => store.now,
    owner: () => `worker:test:${(owners += 1)}`,
    timeoutMs: 60_000,
    leaseTtlMs: 60_000,
    renewEveryMs: 60_000,
    ...over,
  };
}

/** An approved attempt waiting for its publication. */
function approved(over: Parameters<FakeStore["add"]>[0] = {}) {
  return store.add({ state: "awaiting_approval", rowVersion: 7, approvedAt: store.now, ...over });
}

/** The agent records the pull request on the attempt, as the publisher does, and answers. */
function publishes(request: Record<string, unknown>): Response {
  store.get().publication = PUBLICATION;
  return answer(request);
}

const run = (over: Partial<PublicationDeps> = {}) =>
  processRepairPublication({ attemptId: "att_1", projectId: "proj_1" }, deps(over));
const publishCalls = () => calls.filter((c) => c.url.endsWith("/publish"));

beforeEach(() => {
  store = new FakeStore();
  calls = [];
  owners = 0;
  capabilities = () => Response.json(CAPS);
  agent = async (request) => publishes(request);
  vi.stubEnv("INTERNAL_API_SECRET", ENV.INTERNAL_API_SECRET);
});
afterEach(() => vi.unstubAllEnvs());

describe("publishing an approved attempt", () => {
  it("claims the lease, asks the agent to publish under it and records published", async () => {
    approved();
    expect(await run()).toEqual({ status: "finished", state: "published", reason: null });
    expect(publishCalls()).toHaveLength(1);
    expect(publishCalls()[0]).toMatchObject({
      url: "http://agent.test/api/v1/projects/proj_1/repair-attempts/att_1/publish",
      body: { protocol: 1, leaseOwner: "worker:test:1", rowVersion: 8, mode: "publish" },
    });
    expect(store.get()).toMatchObject({ state: "published", leaseOwner: null });
  });

  it("does nothing for an attempt nobody approved, or one whose project left the rollout", async () => {
    store.add({ state: "awaiting_approval", rowVersion: 7 });
    expect(await run()).toEqual({ status: "skipped" });
    store.get().approvedAt = store.now;
    expect(await run({ env: {} })).toEqual({ status: "skipped" });
    expect(store.get().state).toBe("awaiting_approval");
    expect(publishCalls()).toHaveLength(0);
  });

  it("blocks, writing nothing, when the approval no longer binds the result", async () => {
    approved({ approvalBinds: false });
    expect(await run()).toEqual({ status: "blocked_before_claim", reason: "approval_stale" });
    expect(store.get()).toMatchObject({ state: "blocked", stateReason: "approval_stale" });
    expect(publishCalls()).toHaveLength(0);
  });

  it("blocks when the agent cannot publish", async () => {
    approved();
    capabilities = () => Response.json({ repair: { ...CAPS.repair, operations: ["verify"] } });
    expect(await run()).toEqual({ status: "blocked_before_claim", reason: "agent_unsupported" });
  });

  it("lets only one of two workers publish", async () => {
    approved();
    let release!: () => void;
    agent = (request) => new Promise((resolve) => (release = () => resolve(publishes(request))));
    const first = run();
    await vi.waitFor(() => expect(publishCalls()).toHaveLength(1));
    expect(await run()).toEqual({ status: "skipped" });
    release();
    expect(await first).toMatchObject({ status: "finished", state: "published" });
    expect(publishCalls()).toHaveLength(1);
  });

  it("records the agent's blocked reason", async () => {
    approved();
    agent = async (request) =>
      answer(request, { outcome: "blocked", reason: "branch_mismatch", publication: null });
    expect(await run()).toEqual({
      status: "finished",
      state: "blocked",
      reason: "branch_mismatch",
    });
    expect(store.get().stateReason).toBe("branch_mismatch");
  });
});

describe("an outcome that is not known", () => {
  it.each([
    ["a retry answer", async (r: Record<string, unknown>) => answer(r, { outcome: "retry" })],
    [
      "an unreachable agent",
      async () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])(
    "applies nothing on %s: the attempt stays publishing until its lease runs out",
    async (_l, a) => {
      approved();
      agent = a;
      expect(await run()).toEqual({ status: "left_to_reconcile" });
      expect(store.get()).toMatchObject({ state: "publishing", stateReason: null });
    },
  );

  it("applies nothing when the agent says published but no pull request is recorded", async () => {
    approved();
    agent = async (request) => answer(request);
    expect(await run()).toEqual({ status: "left_to_reconcile" });
    expect(store.get().state).toBe("publishing");
  });

  it.each([
    ["a refusal", async () => new Response("no", { status: 409 }), "agent_refused"],
    ["an invalid answer", async () => Response.json({ outcome: "?" }), "agent_answer_invalid"],
    [
      "an answer for another claim",
      async (r: Record<string, unknown>) => answer(r, { rowVersion: 99 }),
      "agent_answer_mismatch",
    ],
  ])(
    "blocks on %s only while nothing reachable was written",
    async (_label, a: (r: Record<string, unknown>) => Promise<Response>, reason) => {
      approved();
      agent = a;
      expect(await run()).toEqual({ status: "finished", state: "blocked", reason });

      store = new FakeStore();
      approved({ publication: { ...PUBLICATION, ref: null, pullRequest: null } });
      expect(await run()).toEqual({ status: "left_to_reconcile" });
      expect(store.get().state).toBe("publishing");
    },
  );

  it("applies nothing once the lease is lost mid-call", async () => {
    approved();
    agent = (request, signal) =>
      new Promise((_resolve, reject) => {
        store.get().leaseOwner = "worker:other";
        signal.addEventListener("abort", () => reject(signal.reason));
        void request;
      });
    expect(await run({ renewEveryMs: 5 })).toEqual({ status: "lease_lost" });
    expect(store.get().state).toBe("publishing");
  });
});

describe("a publication whose publisher went away", () => {
  const cutOff = (over: Parameters<FakeStore["add"]>[0] = {}) =>
    store.add({
      state: "publishing",
      rowVersion: 8,
      approvedAt: store.now,
      leaseOwner: "worker:dead",
      leaseExpiresAt: new Date(store.now.getTime() - 1_000),
      lastStateChangeAt: new Date(store.now.getTime() - 60_000),
      ...over,
    });

  it("is reclaimed and published, keeping its stage clock", async () => {
    const started = cutOff().lastStateChangeAt;
    let clock: Date | undefined;
    agent = async (request) => {
      clock = store.get().lastStateChangeAt;
      return publishes(request);
    };
    expect(await run()).toMatchObject({ status: "finished", state: "published" });
    expect(publishCalls()[0].body).toMatchObject({ rowVersion: 9, mode: "publish" });
    expect(clock).toEqual(started);
  });

  it("is reclaimed even with the rollout off; the agent then only reconciles", async () => {
    cutOff();
    expect(await run({ env: {} })).toMatchObject({ status: "finished", state: "published" });
    expect(publishCalls()).toHaveLength(1);
  });

  it("asks only to reconcile once it is older than its window", async () => {
    cutOff({
      lastStateChangeAt: new Date(store.now.getTime() - REPAIR_PUBLISH_MAX_AGE_MS - 1),
    });
    await run();
    expect(publishCalls()[0].body).toMatchObject({ mode: "reconcile" });
  });

  it("is left alone while its lease is live", async () => {
    cutOff({ leaseExpiresAt: new Date(store.now.getTime() + 60_000) });
    expect(await run()).toEqual({ status: "skipped" });
    expect(publishCalls()).toHaveLength(0);
  });
});

/** A queue that, like BullMQ, keeps one job per id until the job is removed. */
class FakeQueue {
  readonly jobs = new Map<string, RepairPublishJob>();
  async add(_name: string, data: RepairPublishJob, opts: JobsOptions) {
    if (!this.jobs.has(opts.jobId!)) this.jobs.set(opts.jobId!, data);
    expect(opts).toMatchObject({ attempts: 1, removeOnComplete: true, removeOnFail: true });
  }
}

describe("the dispatch tick", () => {
  let queue: FakeQueue;
  const tick = (env: Record<string, string> = ENV, agentCanPublish = async () => true) =>
    runRepairDispatchTick(store.now, {
      db: store.db as never,
      queue: () => ({ add: async () => undefined }),
      publishQueue: () => queue,
      agentCanPublish,
      env,
      listExpired: store.listExpired as never,
      interrupt: store.interrupt as never,
      transition: store.transition as never,
    } satisfies DispatchDeps);
  /** A publication whose publisher went away `secondsAgo`. */
  const lapsed = (id: string, projectId: string, secondsAgo: number) =>
    store.add({
      id,
      projectId,
      state: "publishing",
      rowVersion: 8,
      approvedAt: store.now,
      leaseOwner: "worker:dead",
      leaseExpiresAt: new Date(store.now.getTime() - secondsAgo * 1_000),
    });

  beforeEach(() => {
    queue = new FakeQueue();
  });

  it("presents a verified result for approval, only in the rollout", async () => {
    store.add({ state: "verified", rowVersion: 5 });
    expect((await tick({})).presented).toBe(0);
    expect(store.get().state).toBe("verified");
    expect((await tick()).presented).toBe(1);
    expect(store.get()).toMatchObject({ state: "awaiting_approval", rowVersion: 6 });
    expect(queue.jobs.size).toBe(0);
  });

  it("enqueues an approved attempt once per job id, only in the rollout", async () => {
    approved();
    await tick({});
    expect(queue.jobs.size).toBe(0);
    await tick();
    await tick();
    expect([...queue.jobs.keys()]).toEqual([repairPublishJobId("att_1")]);
  });

  it("presents and enqueues the rollout's attempts however many other projects have older ones", async () => {
    for (let n = 0; n < 250; n += 1) {
      const createTime = new Date(store.now.getTime() - 600_000 + n);
      store.add({
        id: `att_out_v_${n}`,
        projectId: `proj_out_${n}`,
        state: "verified",
        createTime,
      });
      approved({ id: `att_out_a_${n}`, projectId: `proj_out_${n}`, createTime });
    }
    store.add({ id: "att_v", state: "verified", rowVersion: 5 });
    approved({ id: "att_a" });
    const result = await tick();
    expect(result.presented).toBe(1);
    expect(store.get("att_v").state).toBe("awaiting_approval");
    expect([...queue.jobs.keys()]).toEqual([repairPublishJobId("att_a")]);
    expect(store.get("att_out_v_0").state).toBe("verified");
    // Nothing is read for either listing while repairs are off or no project is in the rollout.
    store.rowsRead = 0;
    await tick({ ...ENV, REPAIR_ATTEMPTS_ENABLED: "false" });
    await tick({ ...ENV, REPAIR_ATTEMPTS_PROJECT_IDS: "" });
    expect(store.rowsRead).toBe(0);
  });

  it("enqueues a publication whose lease ran out, whatever the rollout says", async () => {
    store.add({
      state: "publishing",
      rowVersion: 8,
      leaseOwner: "worker:dead",
      leaseExpiresAt: new Date(store.now.getTime() - 1_000),
    });
    const result = await tick({});
    expect(result.enqueued).toBe(1);
    expect(result.interrupted).toBe(0);
    expect(queue.jobs.get(repairPublishJobId("att_1"))).toEqual({
      attemptId: "att_1",
      projectId: "proj_1",
    });
    expect(store.get().state).toBe("publishing");
  });

  it("reaches a live project's lapsed publication behind any number of deleted projects' ones", async () => {
    store.deletedProjects.add("proj_gone");
    for (let i = 0; i < 250; i += 1) lapsed(`att_gone_${i}`, "proj_gone", 3_600 + i);
    lapsed("att_1", "proj_1", 1);
    await tick();
    expect([...queue.jobs.keys()]).toEqual([repairPublishJobId("att_1")]);
  });

  it("asks the agent once per tick, and enqueues no lapsed publication while it cannot publish", async () => {
    for (let i = 0; i < 50; i += 1) lapsed(`att_${i}`, "proj_1", 60 + i);
    let asked = 0;
    const cannot = async () => {
      asked += 1;
      return false;
    };
    expect((await tick(ENV, cannot)).enqueued).toBe(0);
    expect(asked).toBe(1);
    expect(queue.jobs.size).toBe(0);
    // An agent that cannot be asked is treated the same way.
    await tick(ENV, async () => {
      asked += 1;
      throw new Error("agent down");
    });
    expect(asked).toBe(2);
    expect(queue.jobs.size).toBe(0);
    expect((await tick()).enqueued).toBe(50);
  });

  it("does not ask the agent when no publication has lapsed", async () => {
    approved();
    let asked = 0;
    await tick(ENV, async () => {
      asked += 1;
      return true;
    });
    expect(asked).toBe(0);
    expect(queue.jobs.size).toBe(1);
  });
});
