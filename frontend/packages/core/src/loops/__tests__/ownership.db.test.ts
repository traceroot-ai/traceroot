import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { claimNextLoopAttempt, dispatchLoopAttempt } from "../durable-dispatch.ts";
import {
  finalizeLoopUsage,
  finalizeLoopUsageInTransaction,
  recordLoopCallUsage,
} from "../attempt-usage.ts";
import {
  claimLoopAttempt,
  heartbeatLoopAttempt,
  withLoopAttempt,
  storeLoopAttemptResult,
} from "../ownership.ts";
import { createLoopWithDetector, createRun, upsertMemory } from "../writes.ts";

const url = process.env.TEST_DATABASE_URL;
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (null as never);
const suffix = Math.random().toString(36).slice(2);
const workspaceId = `w_ownership_${suffix}`;
const projectId = `p_ownership_${suffix}`;

describe.skipIf(!url)("Loop attempt ownership on Postgres", () => {
  let runId: string;
  let loopId: string;
  let sessionId: string;
  beforeAll(async () => {
    await db.workspace.create({ data: { id: workspaceId, name: "ownership" } });
    await db.project.create({ data: { id: projectId, workspaceId, name: "ownership" } });
    const loop = await db.$transaction((tx) =>
      createLoopWithDetector(tx, {
        projectId,
        createdBy: "test",
        name: "ownership",
        template: null,
        instructions: "look",
        schedule: { kind: "interval", intervalHours: 6 },
        dryRun: false,
        lookbackHours: 24,
        model: null,
        provider: null,
        source: null,
        now: new Date(),
      }),
    );
    loopId = loop.id;
    const run = await db.$transaction((tx) =>
      createRun(tx, { loopId, projectId, trigger: "manual" }),
    );
    runId = run.id;
    const session = await db.aISession.create({ data: { projectId, workspaceId } });
    sessionId = session.id;
    await db.loopRun.update({ where: { id: runId }, data: { status: "running", sessionId } });
    await db.$executeRaw`UPDATE loop_runs SET durable_deadline = clock_timestamp() + interval '1 minute' WHERE id = ${runId}`;
  });
  afterAll(async () => {
    await db.workspace.delete({ where: { id: workspaceId } });
    await db.$disconnect();
  });

  it("serializes claims and rejects stale shared writes after transfer", async () => {
    const one = { runId, loopId, projectId, sessionId, attempt: 1, owner: `one-${suffix}` };
    const two = { ...one, owner: `two-${suffix}` };
    const counts = await Promise.all([
      claimLoopAttempt(db, one, 30_000),
      claimLoopAttempt(db, two, 30_000),
    ]);
    expect(counts.filter(Boolean)).toHaveLength(1);
    const winner = counts[0] ? one : two;
    const loser = counts[0] ? two : one;
    expect(await heartbeatLoopAttempt(db, winner, 30_000)).toBe(true);
    expect(
      await withLoopAttempt(db, winner, (tx) =>
        upsertMemory(tx, {
          projectId,
          loopId,
          runId,
          key: "baseline",
          content: "first",
        }),
      ),
    ).toMatchObject({ ok: true });
    await db.$executeRaw`UPDATE loop_runs SET durable_lease_until = clock_timestamp() - interval '1 second' WHERE id = ${runId}`;
    expect(await claimLoopAttempt(db, loser, 30_000)).toBe(false);
    await db.$executeRaw`UPDATE loop_runs SET durable_owner = NULL WHERE id = ${runId}`;
    expect(await claimLoopAttempt(db, loser, 30_000)).toBe(true);
    expect(await heartbeatLoopAttempt(db, winner, 30_000)).toBe(false);
    const usage = {
      model: "test-model",
      provider: "test-provider",
      isByok: false,
      inputTokens: 12,
      outputTokens: 3,
      cost: 0.01,
    };
    expect(await recordLoopCallUsage(db, winner, 0, usage)).toBe(true);
    expect(await recordLoopCallUsage(db, winner, 0, usage)).toBe(false);
    await expect(
      recordLoopCallUsage(db, { ...winner, projectId: "other" }, 1, usage),
    ).rejects.toThrow("cannot be recorded");
    await expect(recordLoopCallUsage(db, winner, 0, { ...usage, inputTokens: 99 })).rejects.toThrow(
      "cannot be recorded",
    );
    expect(await db.aIMessage.count({ where: { workspaceId, inputTokens: { not: null } } })).toBe(
      0,
    );
    await expect(
      db.$transaction(async (tx) => {
        expect(await finalizeLoopUsageInTransaction(tx, winner)).toBe(true);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.aIMessage.count({ where: { workspaceId, inputTokens: { not: null } } })).toBe(
      0,
    );
    expect(await finalizeLoopUsage(db, winner)).toBe(true);
    expect(await finalizeLoopUsage(db, winner)).toBe(false);
    const beforeReceipt = new Date();
    expect(await recordLoopCallUsage(db, winner, 1, usage)).toBe(true);
    const [firstReceipt] = await db.$queryRaw<Array<{ received_at: Date }>>`
      SELECT received_at FROM loop_call_receipts WHERE owner = ${winner.owner} AND call_index = 1`;
    expect(firstReceipt.received_at.getTime()).toBeGreaterThanOrEqual(
      beforeReceipt.getTime() - 1000,
    );
    expect(firstReceipt.received_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    expect(await recordLoopCallUsage(db, winner, 1, usage)).toBe(false);
    const [duplicateReceipt] = await db.$queryRaw<Array<{ received_at: Date }>>`
      SELECT received_at FROM loop_call_receipts WHERE owner = ${winner.owner} AND call_index = 1`;
    expect(duplicateReceipt.received_at).toEqual(firstReceipt.received_at);
    const duplicates = await Promise.all([
      recordLoopCallUsage(db, winner, 2, usage),
      recordLoopCallUsage(db, winner, 2, usage),
    ]);
    expect(duplicates.filter(Boolean)).toHaveLength(1);
    await expect(
      recordLoopCallUsage(db, { ...winner, owner: "invalid" }, 2, usage),
    ).rejects.toThrow("cannot be recorded");
    const late = await db.$queryRaw<Array<{ call_index: number; late: boolean }>>`
      SELECT call_index, late FROM loop_call_receipts WHERE owner = ${winner.owner} ORDER BY call_index`;
    expect(late).toEqual([
      { call_index: 0, late: false },
      { call_index: 1, late: true },
      { call_index: 2, late: true },
    ]);
    const totals = await db.aIMessage.aggregate({
      where: { workspaceId, kind: "loop", inputTokens: { not: null } },
      _sum: { inputTokens: true, outputTokens: true, cost: true },
    });
    expect(totals._sum.inputTokens).toBe(12);
    expect(totals._sum.outputTokens).toBe(3);
    expect(Number(totals._sum.cost)).toBe(0.01);

    expect(
      await withLoopAttempt(db, winner, (tx) =>
        upsertMemory(tx, {
          projectId,
          loopId,
          runId,
          key: "baseline",
          content: "stale",
        }),
      ),
    ).toBeNull();
    expect(
      (
        await db.loopMemory.findUniqueOrThrow({
          where: { projectId_key: { projectId, key: "baseline" } },
        })
      ).content,
    ).toBe("first");
    expect(
      await withLoopAttempt(db, loser, async (tx) => {
        await tx.$executeRaw`UPDATE loop_runs SET durable_deadline = clock_timestamp() - interval '1 second' WHERE id = ${runId}`;
        return upsertMemory(tx, { projectId, loopId, runId, key: "baseline", content: "expired" });
      }),
    ).toBeNull();
    expect(
      (
        await db.loopMemory.findUniqueOrThrow({
          where: { projectId_key: { projectId, key: "baseline" } },
        })
      ).content,
    ).toBe("first");
    expect(await withLoopAttempt(db, { ...loser, attempt: 2 }, async () => true)).toBeNull();
    expect(
      await withLoopAttempt(db, { ...loser, projectId: "other" }, async () => true),
    ).toBeNull();
    expect(
      await withLoopAttempt(db, { ...loser, sessionId: "other" }, async () => true),
    ).toBeNull();
    expect(await storeLoopAttemptResult(db, winner, { summary: "stale" })).toBe(false);
    expect(await storeLoopAttemptResult(db, loser, { summary: "accepted" })).toBe(true);
    expect(await storeLoopAttemptResult(db, loser, { summary: "duplicate" })).toBe(false);
    const rows = await db.$queryRaw<
      Array<{ durable_result: { summary: string } }>
    >`SELECT durable_result FROM loop_runs WHERE id = ${runId}`;
    expect(rows[0].durable_result).toEqual({ summary: "accepted" });
    await db.loopRun.delete({ where: { id: runId } });
    expect(await finalizeLoopUsage(db, winner)).toBe(false);
  });
  it("claims the dispatched metered session once and never replays a lost owner", async () => {
    const run = await db.$transaction((tx) =>
      createRun(tx, { loopId, projectId, trigger: "manual" }),
    );
    await db.loopRun.update({ where: { id: run.id }, data: { status: "running", sessionId } });
    const job = {
      runId: run.id,
      projectId,
      attempt: 1,
      sessionId,
      deadline: new Date(Date.now() + 60_000),
      model: null,
      provider: null,
      source: null,
    };
    await db.$executeRaw`UPDATE loop_runs SET durable_deadline = ${job.deadline} WHERE id = ${run.id}`;
    expect(await claimNextLoopAttempt(db, 30_000)).toBeNull();
    expect(await dispatchLoopAttempt(db, job)).toBe(true);
    expect(await dispatchLoopAttempt(db, job)).toBe(false);
    const contenders = await Promise.all([
      claimNextLoopAttempt(db, 30_000),
      claimNextLoopAttempt(db, 30_000),
    ]);
    expect(contenders.filter(Boolean)).toHaveLength(1);
    const owner = contenders.find(Boolean)!;
    expect(owner.identity.sessionId).toBe(sessionId);
    const tiny = {
      model: "test-model",
      provider: "test-provider",
      isByok: false,
      inputTokens: 1,
      outputTokens: 1,
      cost: 0.0000004,
    };
    expect(await recordLoopCallUsage(db, owner.identity, 0, tiny)).toBe(true);
    expect(await recordLoopCallUsage(db, owner.identity, 0, tiny)).toBe(false);
    expect(await recordLoopCallUsage(db, owner.identity, 1, tiny)).toBe(true);
    expect(await db.aIMessage.count({ where: { sessionId, inputTokens: 2 } })).toBe(0);
    expect(await finalizeLoopUsage(db, owner.identity)).toBe(true);
    expect(await finalizeLoopUsage(db, owner.identity)).toBe(false);
    const rounded = await db.aIMessage.findMany({ where: { sessionId, inputTokens: 2 } });
    expect(rounded).toHaveLength(1);
    expect(Number(rounded[0].cost)).toBe(0.000001);

    await db.$executeRaw`UPDATE loop_runs SET durable_lease_until = clock_timestamp() - interval '1 second' WHERE id = ${run.id}`;
    expect(await claimNextLoopAttempt(db, 30_000)).toBeNull();
    expect(await storeLoopAttemptResult(db, owner.identity, { summary: "stale" })).toBe(false);
  });
});
