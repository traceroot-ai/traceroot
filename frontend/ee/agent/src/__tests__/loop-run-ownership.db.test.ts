import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@traceroot/core";
import {
  claimLoopAttempt,
  countFreeLoopRunsUsed,
  countProjectLoopRunsSince,
  createLoopWithDetector,
  finalizeLoopUsage,
  createRun,
  recordLoopCallUsage,
} from "@traceroot/core/loops";
import { runAgent } from "../agent.js";
import { runAgentStream } from "../run-stream.js";
import { PendingDecisions } from "../pending-decisions.js";
import { UsageAccumulator } from "../usage-accumulator.js";
import { SessionManager } from "../session.js";

vi.mock("../agent.js", () => ({ runAgent: vi.fn() }));

const enabled = Boolean(
  process.env.TEST_DATABASE_URL && process.env.TEST_DATABASE_URL === process.env.DATABASE_URL,
);
const suffix = Math.random().toString(36).slice(2);
const workspaceId = `w_session_fence_${suffix}`;
const projectId = `p_session_fence_${suffix}`;

describe.skipIf(!enabled)("Loop session persistence on Postgres", () => {
  let loopId: string;
  let runId: string;
  let sessionId: string;
  beforeAll(async () => {
    await prisma.workspace.create({ data: { id: workspaceId, name: "test" } });
    await prisma.project.create({ data: { id: projectId, workspaceId, name: "test" } });
    const loop = await prisma.$transaction((tx) =>
      createLoopWithDetector(tx, {
        projectId,
        createdBy: "test",
        name: "test",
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
    const run = await prisma.$transaction((tx) =>
      createRun(tx, { loopId, projectId, trigger: "manual" }),
    );
    runId = run.id;
    const session = await prisma.aISession.create({ data: { projectId, workspaceId } });
    sessionId = session.id;
    await prisma.loopRun.update({ where: { id: runId }, data: { status: "running", sessionId } });
    await prisma.$executeRaw`UPDATE loop_runs SET durable_deadline = clock_timestamp() + interval '1 minute' WHERE id = ${runId}`;
  });
  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } });
    await prisma.$disconnect();
  });
  it("rejects a stale session message after ownership moves", async () => {
    const first = { runId, loopId, projectId, sessionId, attempt: 1, owner: `first-${suffix}` };
    expect(await claimLoopAttempt(prisma, first, 30_000)).toBe(true);
    const manager = new SessionManager(sessionId, first);
    await manager.appendMessage("user", "before", { turnKind: "loop_execution" });
    expect(await countProjectLoopRunsSince(prisma, projectId, new Date(Date.now() - 60_000))).toBe(
      1,
    );
    await manager.appendMessage("assistant", "actual reply", { turnKind: "loop_execution" });
    expect(await countFreeLoopRunsUsed(prisma, workspaceId)).toBe(1);
    expect(await countProjectLoopRunsSince(prisma, projectId, new Date(Date.now() - 60_000))).toBe(
      1,
    );
    await prisma.$executeRaw`UPDATE loop_runs SET durable_lease_until = clock_timestamp() - interval '1 second' WHERE id = ${runId}`;
    await expect(
      manager.appendMessage("assistant", "stale", { turnKind: "loop_execution" }),
    ).rejects.toThrow("no longer owns");
    await expect(
      manager.appendMessage("assistant", "", { turnKind: "loop_execution" }, undefined, {
        model: "test-model",
        provider: "test-provider",
        isByok: false,
        inputTokens: 12,
        outputTokens: 3,
        cost: 0.01,
      }),
    ).rejects.toThrow("no longer owns");
    const accumulator = new UsageAccumulator(async (index, usage) => {
      await recordLoopCallUsage(prisma, first, index, usage);
    });
    accumulator.onEvent({
      type: "message_end",
      message: {
        model: "test-model",
        provider: "test-provider",
        usage: { input: 12, output: 3, cost: { total: 0.01 } },
      },
    } as never);
    await accumulator.toTokenUsage(false);
    expect(await prisma.aIMessage.count({ where: { sessionId, inputTokens: { not: null } } })).toBe(
      0,
    );
    expect(await finalizeLoopUsage(prisma, first)).toBe(true);
    const sums = await prisma.aIMessage.aggregate({
      where: { sessionId, kind: "loop" },
      _sum: { inputTokens: true, outputTokens: true, cost: true },
    });
    expect(sums._sum.inputTokens).toBe(12);
    expect(sums._sum.outputTokens).toBe(3);
    expect(Number(sums._sum.cost)).toBe(0.01);
    expect(await prisma.aIMessage.count({ where: { sessionId } })).toBe(3);
    expect(() => new SessionManager("other", first)).toThrow("mismatch");
  });
  it("records call usage once without copying totals onto the final assistant row", async () => {
    const run = await prisma.$transaction((tx) =>
      createRun(tx, { loopId, projectId, trigger: "manual" }),
    );
    const session = await prisma.aISession.create({ data: { projectId, workspaceId } });
    await prisma.loopRun.update({
      where: { id: run.id },
      data: { status: "running", sessionId: session.id },
    });
    await prisma.$executeRaw`UPDATE loop_runs SET durable_deadline = clock_timestamp() + interval '1 minute' WHERE id = ${run.id}`;
    const identity = {
      runId: run.id,
      loopId,
      projectId,
      sessionId: session.id,
      attempt: 1,
      owner: `billing-${suffix}`,
    };
    expect(await claimLoopAttempt(prisma, identity, 30_000)).toBe(true);
    vi.mocked(runAgent).mockImplementation(async (_agent, _message, handler) => {
      handler.onEvent({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "answer" },
      } as never);
      handler.onEvent({
        type: "message_end",
        message: {
          model: "test-model",
          provider: "test-provider",
          usage: { input: 12, output: 3, cost: { total: 0.01 } },
        },
      } as never);
      handler.onDone();
    });
    const result = await runAgentStream(
      { writeSSE: () => undefined, write: () => undefined, onAbort: () => undefined },
      {
        agent: {} as never,
        message: "test",
        sessionId: session.id,
        channelUserId: "",
        isByok: false,
        sessionManager: new SessionManager(session.id, identity),
        attribution: { turnKind: "loop_execution" },
        loopOwner: identity,
        decisions: new PendingDecisions(),
      },
    );
    expect(result.usage?.inputTokens).toBe(12);
    expect(
      await prisma.aIMessage.count({
        where: { sessionId: session.id, inputTokens: { not: null } },
      }),
    ).toBe(0);
    expect(await finalizeLoopUsage(prisma, identity)).toBe(true);
    const rows = await prisma.aIMessage.findMany({
      where: { sessionId: session.id, role: "assistant" },
    });
    expect(rows.filter((row) => row.inputTokens !== null)).toHaveLength(1);
    expect(rows.find((row) => row.content === "answer")?.inputTokens).toBeNull();
    expect(rows.reduce((sum, row) => sum + (row.inputTokens ?? 0), 0)).toBe(12);
    expect(rows.reduce((sum, row) => sum + Number(row.cost ?? 0), 0)).toBeCloseTo(0.01);
  });
});
