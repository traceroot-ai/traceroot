import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@traceroot/core";
import {
  countFreeLoopRunsUsed,
  countProjectLoopRunsSince,
  createLoopWithDetector,
  createRun,
  dispatchLoopAttempt,
} from "@traceroot/core/loops";
import { runAgent } from "../agent.js";
import { runAgentStream } from "../run-stream.js";
import { PendingDecisions } from "../pending-decisions.js";
import { SessionManager, attemptPersist } from "../session.js";

vi.mock("../agent.js", () => ({ runAgent: vi.fn() }));

const enabled = Boolean(
  process.env.TEST_DATABASE_URL && process.env.TEST_DATABASE_URL === process.env.DATABASE_URL,
);
const suffix = Math.random().toString(36).slice(2);
const workspaceId = `w_session_fence_${suffix}`;
const projectId = `p_session_fence_${suffix}`;

describe.skipIf(!enabled)("Loop session persistence on Postgres", () => {
  let loopId: string;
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
  });
  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } });
    await prisma.$disconnect();
  });

  // Dispatches a running run's attempt and owns it directly, so other claimable rows can't interfere.
  async function ownedAttempt(owner: string) {
    const session = await prisma.aISession.create({ data: { projectId, workspaceId } });
    const run = await prisma.$transaction((tx) =>
      createRun(tx, {
        loopId,
        projectId,
        trigger: "manual",
        status: "running",
        data: { sessionId: session.id, startedAt: new Date() },
      }),
    );
    expect(
      await dispatchLoopAttempt(prisma, {
        runId: run.id,
        attempt: 1,
        sessionId: session.id,
        timeoutMs: 60_000,
        model: null,
        provider: null,
        source: null,
      }),
    ).toBe(true);
    await prisma.$executeRaw`UPDATE loop_run_attempts SET owner = ${owner},
      lease_until = (clock_timestamp() AT TIME ZONE 'UTC') + interval '30 seconds' WHERE run_id = ${run.id}`;
    return { runId: run.id, sessionId: session.id };
  }

  it("rejects a stale session message after ownership moves", async () => {
    const owner = `first-${suffix}`;
    const { runId, sessionId } = await ownedAttempt(owner);
    const manager = new SessionManager(sessionId, attemptPersist(owner));
    await manager.appendMessage("user", "before", { turnKind: "loop_execution" });
    await manager.appendMessage("assistant", "actual reply", { turnKind: "loop_execution" });
    expect(await countFreeLoopRunsUsed(prisma, workspaceId)).toBe(1);
    expect(await countProjectLoopRunsSince(prisma, projectId, new Date(Date.now() - 60_000))).toBe(
      1,
    );
    await prisma.$executeRaw`UPDATE loop_run_attempts SET lease_until = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second' WHERE run_id = ${runId}`;
    await expect(
      manager.appendMessage("assistant", "stale", { turnKind: "loop_execution" }),
    ).rejects.toThrow("no longer owns");
    expect(await prisma.aIMessage.count({ where: { sessionId } })).toBe(2);
  });

  it("writes the turn's usage once, on the guarded final row", async () => {
    const owner = `billing-${suffix}`;
    const { sessionId } = await ownedAttempt(owner);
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
        sessionId,
        channelUserId: "",
        isByok: false,
        sessionManager: new SessionManager(sessionId, attemptPersist(owner)),
        attribution: { turnKind: "loop_execution" },
        decisions: new PendingDecisions(),
      },
    );
    expect(result.usage?.inputTokens).toBe(12);
    const rows = await prisma.aIMessage.findMany({ where: { sessionId, role: "assistant" } });
    expect(rows.filter((row) => row.inputTokens !== null)).toHaveLength(1);
    expect(rows.reduce((sum, row) => sum + (row.inputTokens ?? 0), 0)).toBe(12);
    expect(rows.reduce((sum, row) => sum + Number(row.cost ?? 0), 0)).toBeCloseTo(0.01);
  });
});
