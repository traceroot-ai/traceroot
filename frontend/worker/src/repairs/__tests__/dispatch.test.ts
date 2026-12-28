/**
 * The dispatch tick: a pending attempt is enqueued under one job id until a worker
 * claims it (so a lost enqueue only delays it), stale or disabled attempts are
 * blocked, and a reproduction whose worker died is interrupted once its lease runs
 * out.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { JobsOptions } from "bullmq";
import {
  REPAIR_DISPATCH_PER_PROJECT,
  runRepairDispatchTick,
  type DispatchDeps,
} from "../dispatch.js";
import type { RepairReproduceJob } from "../../queues/repair-reproduce-queue.js";
import { repairReproduceJobId } from "../../queues/repair-reproduce-queue.js";
import { FakeStore } from "./fake-store.js";

const ENV = { REPAIR_ATTEMPTS_ENABLED: "true", REPAIR_ATTEMPTS_PROJECT_IDS: "proj_1" };

/** A queue that, like BullMQ, keeps one job per id until the job is removed. */
class FakeQueue {
  readonly jobs = new Map<string, RepairReproduceJob>();
  adds = 0;
  failNext = false;
  async add(_name: string, data: RepairReproduceJob, opts: JobsOptions) {
    this.adds += 1;
    if (this.failNext) {
      this.failNext = false;
      throw new Error("Redis connection lost");
    }
    if (!this.jobs.has(opts.jobId!)) this.jobs.set(opts.jobId!, data);
    expect(opts).toMatchObject({ attempts: 1, removeOnComplete: true, removeOnFail: true });
  }
}

let store: FakeStore;
let queue: FakeQueue;

function deps(env: Record<string, string> = ENV): DispatchDeps {
  return {
    db: store.db as never,
    queue: () => queue,
    env,
    listExpired: store.listExpired as never,
    interrupt: store.interrupt as never,
    transition: store.transition as never,
  };
}

beforeEach(() => {
  store = new FakeStore();
  queue = new FakeQueue();
});

describe("the repair dispatch tick", () => {
  it("enqueues a pending attempt once per job id, however many ticks see it", async () => {
    store.add();
    await runRepairDispatchTick(store.now, deps());
    await runRepairDispatchTick(store.now, deps());
    expect([...queue.jobs.keys()]).toEqual([repairReproduceJobId("att_1")]);
    expect(queue.jobs.get(repairReproduceJobId("att_1"))).toEqual({
      attemptId: "att_1",
      projectId: "proj_1",
    });
  });

  it("recovers a lost enqueue on the next tick", async () => {
    store.add();
    queue.failNext = true;
    const first = await runRepairDispatchTick(store.now, deps());
    expect(first.enqueued).toBe(0);
    expect(queue.jobs.size).toBe(0);
    const second = await runRepairDispatchTick(store.now, deps());
    expect(second.enqueued).toBe(1);
    expect(queue.jobs.size).toBe(1);
  });

  it("stops enqueueing once a worker claimed the attempt", async () => {
    store.add();
    await store.claim(null, {
      projectId: "proj_1",
      attemptId: "att_1",
      expectedRowVersion: 0,
      to: "reproducing",
      owner: "w",
      ttlMs: 60_000,
    });
    expect((await runRepairDispatchTick(store.now, deps())).enqueued).toBe(0);
  });

  it("blocks pending attempts of projects that left the rollout, and stale ones", async () => {
    store.add({ id: "att_off", projectId: "proj_off" });
    store.add({ id: "att_old", createTime: new Date(store.now.getTime() - 31 * 60_000) });
    store.add({ id: "att_ok" });
    const result = await runRepairDispatchTick(store.now, deps());
    expect(result).toMatchObject({ enqueued: 1, blocked: 2 });
    expect(store.get("att_off")).toMatchObject({
      state: "blocked",
      stateReason: "repairs_disabled",
    });
    expect(store.get("att_old")).toMatchObject({
      state: "blocked",
      stateReason: "dispatch_expired",
    });
    expect(store.get("att_ok").state).toBe("pending");
  });

  it("takes live projects' attempts only, oldest first, a few per project per tick", async () => {
    store.add({ id: "att_gone", projectId: "proj_gone" });
    store.deletedProjects.add("proj_gone");
    for (let n = 0; n < 201; n += 1) {
      store.add({ id: `att_${n}`, createTime: new Date(store.now.getTime() - n * 1000) });
    }
    expect((await runRepairDispatchTick(store.now, deps())).enqueued).toBe(
      REPAIR_DISPATCH_PER_PROJECT,
    );
    expect(queue.jobs.has(repairReproduceJobId("att_200"))).toBe(true);
    expect(queue.jobs.has(repairReproduceJobId("att_0"))).toBe(false);
    expect(queue.jobs.has(repairReproduceJobId("att_gone"))).toBe(false);
  });

  it("gives every project its turn, however many attempts another project started", async () => {
    const env = { ...ENV, REPAIR_ATTEMPTS_PROJECT_IDS: "proj_1,proj_2" };
    // proj_1 starts a burst first; proj_2's one start is the newest attempt of all.
    for (let n = 0; n < 300; n += 1) {
      store.add({ id: `att_burst_${n}`, createTime: new Date(store.now.getTime() - 600_000 + n) });
    }
    store.add({ id: "att_other", projectId: "proj_2" });
    const result = await runRepairDispatchTick(store.now, deps(env));
    expect(queue.jobs.has(repairReproduceJobId("att_other"))).toBe(true);
    expect(result.enqueued).toBe(REPAIR_DISPATCH_PER_PROJECT + 1);
    // The burst's oldest come first; the rest wait for later ticks, never ahead of proj_2.
    expect(queue.jobs.has(repairReproduceJobId("att_burst_0"))).toBe(true);
    expect(queue.jobs.has(repairReproduceJobId(`att_burst_${REPAIR_DISPATCH_PER_PROJECT}`))).toBe(
      false,
    );
    // One query for the projects, one per project.
    expect(store.findManyCalls).toBe(3);
  });

  it("reads a bounded number of rows per tick, however many attempts wait", async () => {
    for (let n = 0; n < 1000; n += 1) {
      store.add({ id: `att_wait_${n}`, createTime: new Date(store.now.getTime() - 600_000 + n) });
    }
    await runRepairDispatchTick(store.now, deps());
    // The project list, then that project's oldest few: never every waiting row.
    expect(store.rowsRead).toBe(1 + REPAIR_DISPATCH_PER_PROJECT);
  });

  it("interrupts an expired reproduction behind any number of expired publishing leases", async () => {
    for (let n = 0; n < 250; n += 1) {
      const id = `att_pub_${n}`;
      store.add({ id });
      Object.assign(store.get(id), {
        state: "publishing",
        leaseOwner: "publisher",
        leaseExpiresAt: new Date(store.now.getTime() - 3_600_000 + n),
      });
    }
    store.add({ id: "att_repro" });
    await store.claim(null, {
      projectId: "proj_1",
      attemptId: "att_repro",
      expectedRowVersion: 0,
      to: "reproducing",
      owner: "dead-worker",
      ttlMs: 60_000,
    });
    const later = new Date(store.now.getTime() + 61_000);
    expect((await runRepairDispatchTick(later, deps())).interrupted).toBe(1);
    expect(store.get("att_repro")).toMatchObject({ state: "interrupted" });
    expect(store.get("att_pub_0").state).toBe("publishing");
  });

  it("interrupts an expired verification too", async () => {
    store.add();
    Object.assign(store.get(), {
      state: "verifying",
      leaseOwner: "dead-worker",
      leaseExpiresAt: new Date(store.now.getTime() - 1),
    });
    expect((await runRepairDispatchTick(store.now, deps())).interrupted).toBe(1);
    expect(store.get()).toMatchObject({ state: "interrupted", stateReason: "lease_expired" });
  });

  it("interrupts the other expired leases when one cannot be", async () => {
    for (const id of ["att_1", "att_2"]) {
      store.add({ id });
      await store.claim(null, {
        projectId: "proj_1",
        attemptId: id,
        expectedRowVersion: 0,
        to: "reproducing",
        owner: "dead-worker",
        ttlMs: 60_000,
      });
    }
    const interrupt = async (db: unknown, p: { attemptId: string; now?: Date }) => {
      if (p.attemptId === "att_1") throw new Error("connection reset");
      return store.interrupt(db, p);
    };
    const later = new Date(store.now.getTime() + 61_000);
    const result = await runRepairDispatchTick(later, {
      ...deps(),
      interrupt: interrupt as never,
    });
    expect(result.interrupted).toBe(1);
    expect(store.get("att_2").state).toBe("interrupted");
  });

  it("interrupts a reproduction whose worker died once its lease runs out", async () => {
    store.add();
    await store.claim(null, {
      projectId: "proj_1",
      attemptId: "att_1",
      expectedRowVersion: 0,
      to: "reproducing",
      owner: "dead-worker",
      ttlMs: 60_000,
    });
    // Still within its lease: left alone.
    expect((await runRepairDispatchTick(store.now, deps())).interrupted).toBe(0);
    expect(store.get().state).toBe("reproducing");
    // Past it: interrupted, and a late answer from the dead worker cannot apply.
    const later = new Date(store.now.getTime() + 61_000);
    expect((await runRepairDispatchTick(later, deps())).interrupted).toBe(1);
    expect(store.get()).toMatchObject({ state: "interrupted", stateReason: "lease_expired" });
    const late = await store.transition(null, {
      projectId: "proj_1",
      attemptId: "att_1",
      expectedRowVersion: 1,
      to: "reproduced",
      leaseOwner: "dead-worker",
    });
    expect(late.ok).toBe(false);
  });

  it("with repairs switched off, still ends expired leases and pending attempts, and opens no queue", async () => {
    store.add({ id: "att_running" });
    await store.claim(null, {
      projectId: "proj_1",
      attemptId: "att_running",
      expectedRowVersion: 0,
      to: "reproducing",
      owner: "worker-before-rollback",
      ttlMs: 60_000,
    });
    store.add({ id: "att_pending" });
    let opened = 0;
    const off: DispatchDeps = {
      ...deps({}),
      queue: () => {
        opened += 1;
        return queue as never;
      },
    };
    const later = new Date(store.now.getTime() + 61_000);
    expect(await runRepairDispatchTick(later, off)).toEqual({
      enqueued: 0,
      blocked: 1,
      interrupted: 1,
      presented: 0,
    });
    expect(store.get("att_running")).toMatchObject({ state: "interrupted" });
    expect(store.get("att_pending")).toMatchObject({
      state: "blocked",
      stateReason: "repairs_disabled",
    });
    expect(opened).toBe(0);
  });
});
