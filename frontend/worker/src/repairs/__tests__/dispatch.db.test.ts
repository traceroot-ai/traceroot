/**
 * The repair dispatch tick's reads against a real Postgres with the migrations
 * applied: projects come from one grouped query with its limit in SQL, oldest
 * attempt first, live projects only, and reproduced attempts are read for the
 * rollout's projects only. Writes and queues are faked, so the tick never moves
 * another suite's attempts. Skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test dispatch.db
 *
 * Every attempt here was created in 2000, before any other suite's, so this
 * file's attempts are the oldest the tick sees.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@traceroot/core";
import {
  REPAIR_DISPATCH_PER_PROJECT,
  runRepairDispatchTick,
  type DispatchDeps,
} from "../dispatch.js";

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2, 8);
const ids = {
  workspace: `w_dispatch_${suffix}`,
  busy: `p_dispatch_busy_${suffix}`,
  quiet: `p_dispatch_quiet_${suffix}`,
  deleted: `p_dispatch_deleted_${suffix}`,
  outside: `p_dispatch_outside_${suffix}`,
};
const NOW = new Date("2000-01-01T10:30:00Z");
const at = (minute: number) => new Date(Date.UTC(2000, 0, 1, 10, minute));

const db = url
  ? new PrismaClient({
      datasources: { db: { url } },
      log: [{ emit: "event", level: "query" }],
    })
  : (null as never);
const queries: string[] = [];

async function attempt(projectId: string, state: string, createTime: Date, n: number) {
  return db.repairAttempt.create({
    data: {
      id: `att_dispatch_${suffix}_${projectId.slice(11, 15)}_${n}`,
      projectId,
      initiatorUserId: "u_dispatch",
      idempotencyKey: `dispatch-${suffix}-${projectId}-${n}`,
      inputVersion: 1,
      input: {},
      inputSha256: "0".repeat(64),
      sourceTraceStartTime: createTime,
      state,
      createTime,
    },
  });
}

function tick(env: Record<string, string>) {
  const reproduce: string[] = [];
  const verify: string[] = [];
  const deps: DispatchDeps = {
    db: db as never,
    queue: () => ({ add: vi.fn(async (_n, job) => void reproduce.push(job.attemptId)) }) as never,
    verifyQueue: () =>
      ({ add: vi.fn(async (_n, job) => void verify.push(job.attemptId)) }) as never,
    env,
    listExpired: (async () => []) as never,
    interrupt: vi.fn() as never,
    transition: vi.fn(async () => ({ ok: false, reason: "stale" })) as never,
  };
  return { deps, reproduce, verify };
}

describe.skipIf(!url)("the repair dispatch tick on Postgres", () => {
  beforeAll(async () => {
    db.$on("query", (event) => queries.push(event.query));
    await db.workspace.create({ data: { id: ids.workspace, name: `dispatch ${suffix}` } });
    for (const id of [ids.busy, ids.quiet, ids.deleted, ids.outside]) {
      await db.project.create({ data: { id, workspaceId: ids.workspace, name: id } });
    }
    await db.project.update({ where: { id: ids.deleted }, data: { deleteTime: at(0) } });
    // The deleted project's start is the oldest of all; the busy project's burst comes next.
    await attempt(ids.deleted, "pending", at(1), 0);
    for (let n = 0; n < 6; n += 1) await attempt(ids.busy, "pending", at(2 + n), n);
    await attempt(ids.quiet, "pending", at(20), 0);
    // A project outside the rollout has the oldest reproduced attempt.
    await attempt(ids.outside, "reproduced", at(1), 10);
    await attempt(ids.quiet, "reproduced", at(21), 11);
  });
  afterAll(async () => {
    if (!url) return;
    await db.workspace.delete({ where: { id: ids.workspace } });
    await db.$disconnect();
  });

  it("enqueues each live project's oldest few, with the project list limited in SQL", async () => {
    const env = {
      REPAIR_ATTEMPTS_ENABLED: "true",
      REPAIR_ATTEMPTS_PROJECT_IDS: [ids.busy, ids.quiet, ids.deleted].join(","),
    };
    const t = tick(env);
    queries.length = 0;
    await runRepairDispatchTick(NOW, t.deps);
    const mine = t.reproduce.filter((id) => id.includes(suffix));
    expect(mine).toEqual([
      ...Array.from(
        { length: REPAIR_DISPATCH_PER_PROJECT },
        (_, n) => `att_dispatch_${suffix}_${ids.busy.slice(11, 15)}_${n}`,
      ),
      `att_dispatch_${suffix}_${ids.quiet.slice(11, 15)}_0`,
    ]);
    const grouped = queries.filter((q) => q.includes("GROUP BY"));
    expect(grouped.length).toBeGreaterThan(0);
    for (const q of grouped) expect(q).toMatch(/LIMIT/);
  });

  it("reads reproduced attempts of the rollout's projects only", async () => {
    const t = tick({ REPAIR_ATTEMPTS_ENABLED: "true", REPAIR_ATTEMPTS_PROJECT_IDS: ids.quiet });
    queries.length = 0;
    await runRepairDispatchTick(NOW, t.deps);
    expect(t.verify).toEqual([`att_dispatch_${suffix}_${ids.quiet.slice(11, 15)}_11`]);
    // The rollout's projects are a filter of the grouped query, not a check after it.
    expect(queries.some((q) => q.includes("GROUP BY") && /"project_id" IN \(/.test(q))).toBe(true);
  });
});
