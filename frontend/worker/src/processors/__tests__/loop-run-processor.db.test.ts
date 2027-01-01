/**
 * processLoopRun against a real Postgres with the migrations applied: the
 * start's gates and daily cap, the run's finish, its findings and the Loop's
 * failure streak. The agent service (fetch), the model resolver, the window's
 * trace check and the ClickHouse writes and signal enqueue of findings are
 * faked. Skipped unless
 * TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test db.test
 *
 * Every test gets a workspace and project of its own, so no other run counts
 * toward its daily cap, and its Loops have no nextRunAt, so no tick claims them.
 */
vi.mock("../loop-run-transport.js", () => ({
  postLoopRun: async (
    url: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
  ) => {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await response.text() };
  },
}));

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@traceroot/core";
import {
  LOOP_LIMITS,
  countFreeLoopRunsUsed,
  countProjectLoopRunsSince,
  createLoopWithDetector,
  createRun,
  deleteLoopKeepingDetector,
  type LoopAgentResult,
  type LoopRunStatus,
  type LoopRunTrigger,
} from "@traceroot/core/loops";
import {
  LOOP_DAILY_CAP_SKIP,
  LOOP_PAUSED_SKIP,
  LOOP_PLAN_SKIP,
  LOOP_PROJECT_DELETED_SKIP,
  startLoopRun,
} from "../../loops/start.js";
import { loopFindingRunId } from "../../loops/findings.js";
import { PENDING_FINDINGS_KEY, publishLoopFindings } from "../../loops/publish.js";
import {
  LOOP_SESSION_TIMEOUT_ERROR,
  LOOP_SESSION_TIMEOUT_MS,
  noTracesSkip,
  processLoopRun,
} from "../loop-run-processor.js";

vi.stubEnv("INTERNAL_API_SECRET", "unit-test-internal-secret-0123456789abcdef");

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const url = process.env.TEST_DATABASE_URL;
  return url
    ? { ...actual, prisma: new actual.PrismaClient({ datasources: { db: { url } } }) }
    : actual;
});

const mocks = vi.hoisted(() => ({
  resolveProjectModel: vi.fn(),
  writeDetectorFinding: vi.fn(),
  writeDetectorRun: vi.fn(),
  enqueueSignalHits: vi.fn(),
  windowHasTraces: vi.fn(),
  /** Set by a test to stop the worker right after its finish accepted the findings. */
  crashBeforePublish: false,
}));
vi.mock("../../agent/resolve-model.js", () => ({
  resolveProjectModel: mocks.resolveProjectModel,
}));
vi.mock("../../detection/clickhouse-writer.js", () => ({
  writeDetectorFinding: mocks.writeDetectorFinding,
  writeDetectorRun: mocks.writeDetectorRun,
}));
vi.mock("../../ee/signals/queue.js", () => ({ enqueueSignalHits: mocks.enqueueSignalHits }));
vi.mock("../../loops/window-traces.js", () => ({ windowHasTraces: mocks.windowHasTraces }));
vi.mock("../../loops/publish.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../loops/publish.js")>();
  return {
    ...actual,
    publishLoopFindings: (runId: string) =>
      mocks.crashBeforePublish
        ? Promise.reject(new Error("worker stopped"))
        : actual.publishLoopFindings(runId),
  };
});

const url = process.env.TEST_DATABASE_URL;
const billingAtLoad = process.env.ENABLE_BILLING;
const suffix = Math.random().toString(36).slice(2, 8);
const workspaces: string[] = [];
let count = 0;

const fetchMock = vi.fn();
let lastSessionId: string | undefined;

/** The agent service's session create: a real row, as the run links to it. */
async function createSession(target: string): Promise<Response> {
  const projectId = /\/projects\/([^/]+)\/sessions$/.exec(target)![1]!;
  const { workspaceId } = await prisma.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { workspaceId: true },
  });
  const session = await prisma.aISession.create({ data: { projectId, workspaceId } });
  lastSessionId = session.id;
  return Response.json({ id: session.id });
}

/** The kickoff row the agent service writes when it starts a run's turn. */
async function writeKickoff(sessionId: string, workspaceId: string) {
  await prisma.aIMessage.create({
    data: {
      workspaceId,
      sessionId,
      kind: "loop",
      turnKind: "loop_execution",
      role: "user",
      content: "Run the loop.",
    },
  });
}

/** A row of the agent's reply in a Loop turn, which the plan counts a run by. */
async function writeReply(sessionId: string, workspaceId: string) {
  await prisma.aIMessage.create({
    data: { workspaceId, sessionId, kind: "loop", role: "tool_step", content: "list_traces" },
  });
}

function agentAnswers(result: Partial<LoopAgentResult>) {
  fetchMock.mockImplementation(async (target: string, init?: RequestInit) => {
    if (target.endsWith("/sessions")) return createSession(target);
    const { sessionId } = JSON.parse(String(init?.body)) as { sessionId: string };
    const { workspaceId } = await prisma.aISession.findUniqueOrThrow({
      where: { id: sessionId },
      select: { workspaceId: true },
    });
    await writeKickoff(sessionId, workspaceId);
    return Response.json({
      status: "submitted",
      summary: "Nothing recurring in the last 24 hours.",
      tracesRead: 7,
      toolCalls: 12,
      costUsd: 0.42,
      error: null,
      modelUsed: { model: "claude-sonnet", provider: "anthropic", source: "system" },
      findings: [],
      ...result,
    });
  });
}

interface Setup {
  plan?: string;
  project?: { rcaModel?: string; rcaProvider?: string; rcaSource?: string };
  loop?: { model?: string; provider?: string; source?: "system" | "byok"; failureStreak?: number };
}

/** A workspace, project and active Loop of their own. */
async function setup(options: Setup = {}) {
  count += 1;
  const workspaceId = `w_run_${suffix}_${count}`;
  const projectId = `p_run_${suffix}_${count}`;
  workspaces.push(workspaceId);
  await prisma.workspace.create({
    data: {
      id: workspaceId,
      name: workspaceId,
      billingPlan: options.plan ?? "starter",
    },
  });
  await prisma.project.create({
    data: { id: projectId, workspaceId, name: "p", ...options.project },
  });
  const loop = await prisma.$transaction((tx) =>
    createLoopWithDetector(tx, {
      projectId,
      createdBy: "u1",
      name: "Tool errors",
      template: null,
      instructions: "look",
      schedule: { kind: "interval", intervalHours: 1 },
      dryRun: false,
      lookbackHours: 24,
      model: options.loop?.model ?? null,
      provider: options.loop?.provider ?? null,
      source: options.loop?.source ?? null,
      now: new Date(),
    }),
  );
  await prisma.loop.update({
    where: { id: loop.id },
    data: { nextRunAt: null, failureStreak: options.loop?.failureStreak ?? 0 },
  });
  return { workspaceId, projectId, loopId: loop.id };
}

type Ids = Awaited<ReturnType<typeof setup>>;

async function addRun(
  ids: Ids,
  options: {
    trigger?: LoopRunTrigger;
    status?: LoopRunStatus;
    /** The agent started the run's turn: a session with its Loop kickoff row. */
    withTurn?: boolean;
  } = {},
) {
  const sessionId = options.withTurn ? await loopTurn(ids) : null;
  return prisma.$transaction((tx) =>
    createRun(tx, {
      loopId: ids.loopId,
      projectId: ids.projectId,
      trigger: options.trigger ?? "manual",
      status: options.status ?? "pending",
      data: { sessionId },
    }),
  );
}

/** A Loop session with its turn's kickoff row, as the agent service writes it. */
async function loopTurn(ids: Ids): Promise<string> {
  const session = await prisma.aISession.create({
    data: { projectId: ids.projectId, workspaceId: ids.workspaceId },
  });
  await writeKickoff(session.id, ids.workspaceId);
  return session.id;
}

/** Another active Loop in the same project. */
async function addLoop(ids: Ids, name: string): Promise<Ids> {
  const loop = await prisma.$transaction((tx) =>
    createLoopWithDetector(tx, {
      projectId: ids.projectId,
      createdBy: "u1",
      name,
      template: null,
      instructions: "look",
      schedule: { kind: "interval", intervalHours: 1 },
      dryRun: false,
      lookbackHours: 24,
      model: null,
      provider: null,
      source: null,
      now: new Date(),
    }),
  );
  await prisma.loop.update({ where: { id: loop.id }, data: { nextRunAt: null } });
  return { ...ids, loopId: loop.id };
}

/**
 * Runs the workspace used: each a Loop session in which the agent replied,
 * two days ago, so they count toward the plan but not the project's daily cap.
 */
async function useRuns(ids: Ids, count: number) {
  const createTime = new Date(Date.now() - 2 * 24 * 3_600_000);
  for (let i = 0; i < count; i++) {
    const session = await prisma.aISession.create({
      data: { projectId: ids.projectId, workspaceId: ids.workspaceId },
    });
    await prisma.aIMessage.create({
      data: {
        workspaceId: ids.workspaceId,
        sessionId: session.id,
        kind: "loop",
        role: "tool_step",
        content: "list_traces",
        createTime,
      },
    });
  }
}

const runJob = (runId: string) => processLoopRun({ data: { runId } });
const runRow = (id: string) => prisma.loopRun.findUniqueOrThrow({ where: { id } });
const loopRow = (id: string) => prisma.loop.findUniqueOrThrow({ where: { id } });

describe.skipIf(!url)("processLoopRun on Postgres", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    mocks.resolveProjectModel.mockReset().mockResolvedValue({
      model: "claude-sonnet",
      providerName: "anthropic",
      source: "system",
    });
    mocks.writeDetectorFinding.mockReset().mockResolvedValue(undefined);
    mocks.writeDetectorRun.mockReset().mockResolvedValue(undefined);
    mocks.enqueueSignalHits.mockReset().mockResolvedValue(1);
    mocks.windowHasTraces.mockReset().mockResolvedValue(true);
    mocks.crashBeforePublish = false;
    agentAnswers({});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    // Only the plan tests' switch: unstubbing every env would drop the secret stubbed above.
    vi.stubEnv("ENABLE_BILLING", billingAtLoad);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: { in: workspaces } } });
    await prisma.$disconnect();
  });

  describe("the start's gates", () => {
    it("does nothing for a run that is no longer pending", async () => {
      const ids = await setup();
      const run = await addRun(ids, { status: "quiet" });
      await runJob(run.id);
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await runRow(run.id)).status).toBe("quiet");
    });

    it("skips a scheduled run whose loop was paused, without counting it", async () => {
      const ids = await setup();
      const run = await addRun(ids, { trigger: "schedule" });
      await prisma.loop.update({ where: { id: ids.loopId }, data: { status: "paused" } });
      await runJob(run.id);
      const after = await runRow(run.id);
      expect(after).toMatchObject({ status: "skipped_paused", error: LOOP_PAUSED_SKIP });
      expect(after.finishedAt).toBeInstanceOf(Date);
      expect((await loopRow(ids.loopId)).failureStreak).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mocks.resolveProjectModel).not.toHaveBeenCalled();
    });

    it("skips a run whose project was deleted", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      await prisma.project.update({
        where: { id: ids.projectId },
        data: { deleteTime: new Date() },
      });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "skipped_paused",
        error: LOOP_PROJECT_DELETED_SKIP,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not start a run whose loop was paused after the worker loaded it", async () => {
      // The pause lands between the processor's read of the run and its start:
      // the start reads the Loop again, under its row lock, and skips.
      const ids = await setup();
      const run = await addRun(ids);
      const loaded = await prisma.loopRun.findUniqueOrThrow({
        where: { id: run.id },
        include: { loop: true },
      });
      expect(loaded.loop.status).toBe("active");
      await prisma.loop.update({ where: { id: ids.loopId }, data: { status: "paused" } });

      expect(await startLoopRun(loaded)).toBe("skipped");
      expect(await runRow(run.id)).toMatchObject({
        status: "skipped_paused",
        startedAt: null,
      });
    });

    it("skips as blocked once a Free workspace used its loop runs, before any billing pass", async () => {
      vi.stubEnv("ENABLE_BILLING", "true");
      const ids = await setup({ plan: "free" });
      await useRuns(ids, 30);
      const run = await addRun(ids);
      await runJob(run.id);
      const after = await runRow(run.id);
      expect(after).toMatchObject({ status: "skipped_blocked", error: LOOP_PLAN_SKIP });
      expect(after.finishedAt).toBeInstanceOf(Date);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    describe.each(["daily", "free"])("retry at the %s cap", (cap) => {
      it.each([true, false])(
        "counts the retry correctly when its session already counted: %s",
        async (alreadyCounted) => {
          vi.stubEnv("ENABLE_BILLING", "true");
          const ids = await setup({ plan: cap === "free" ? "free" : "starter" });
          const chargedToOthers =
            (cap === "free" ? 30 : LOOP_LIMITS.runsPerProjectPerDay) - Number(alreadyCounted);
          if (cap === "free") {
            await useRuns(ids, chargedToOthers);
          } else {
            for (let i = 0; i < chargedToOthers; i++) await loopTurn(ids);
          }
          const run = await addRun(ids);
          const session = await prisma.aISession.create({
            data: { projectId: ids.projectId, workspaceId: ids.workspaceId },
          });
          // A kickoff counts toward the daily cap. The Free plan needs a reply.
          if (cap === "free" || alreadyCounted) await writeKickoff(session.id, ids.workspaceId);
          if (cap === "free" && alreadyCounted) await writeReply(session.id, ids.workspaceId);
          await prisma.loopRun.update({
            where: { id: run.id },
            data: { attempts: 2, sessionId: session.id },
          });
          await runJob(run.id);
          expect(await runRow(run.id)).toMatchObject({
            status: alreadyCounted ? "quiet" : "skipped_blocked",
            sessionId: session.id,
          });
          expect(fetchMock).toHaveBeenCalledTimes(alreadyCounted ? 1 : 0);
          const next = await addRun(ids);
          await runJob(next.id);
          expect((await runRow(next.id)).status).toBe("skipped_blocked");
        },
      );
    });

    it("starts a Free workspace's last plan run", async () => {
      vi.stubEnv("ENABLE_BILLING", "true");
      const ids = await setup({ plan: "free" });
      await useRuns(ids, 29);
      const run = await addRun(ids);
      await runJob(run.id);
      expect((await runRow(run.id)).status).toBe("quiet");
    });

    it("lets a paid workspace run whatever it used", async () => {
      vi.stubEnv("ENABLE_BILLING", "true");
      const ids = await setup({ plan: "pro" });
      await useRuns(ids, 30);
      const run = await addRun(ids);
      await runJob(run.id);
      expect((await runRow(run.id)).status).toBe("quiet");
    });

    it("starts only one of two projects' runs at a Free workspace's last plan run", async () => {
      vi.stubEnv("ENABLE_BILLING", "true");
      const ids = await setup({ plan: "free" });
      await useRuns(ids, 29);
      const otherProject = `${ids.projectId}_b`;
      await prisma.project.create({
        data: { id: otherProject, workspaceId: ids.workspaceId, name: "b" },
      });
      const other = await prisma.$transaction((tx) =>
        createLoopWithDetector(tx, {
          projectId: otherProject,
          createdBy: "u1",
          name: "Slow lookups",
          template: null,
          instructions: "look",
          schedule: { kind: "interval", intervalHours: 1 },
          dryRun: false,
          lookbackHours: 24,
          model: null,
          provider: null,
          source: null,
          now: new Date(),
        }),
      );
      const runs = [
        await addRun(ids),
        await addRun({ ...ids, projectId: otherProject, loopId: other.id }),
      ];
      const starts = await Promise.all(runs.map((run) => startLoopRun(run)));
      expect(starts.sort()).toEqual(["skipped", "started"]);
      const statuses = await Promise.all(runs.map(async (run) => (await runRow(run.id)).status));
      expect(statuses.sort()).toEqual(["running", "skipped_blocked"]);
    });

    it("starts a First look run on a paused loop, and leaves the loop paused", async () => {
      const ids = await setup();
      await prisma.loop.update({ where: { id: ids.loopId }, data: { status: "paused" } });
      const run = await addRun(ids, { trigger: "first_look" });
      await runJob(run.id);
      expect((await runRow(run.id)).status).toBe("quiet");
      expect((await loopRow(ids.loopId)).status).toBe("paused");
    });

    it("starts a First look run in a Free workspace that used all its loop runs", async () => {
      vi.stubEnv("ENABLE_BILLING", "true");
      const ids = await setup({ plan: "free" });
      await useRuns(ids, 30);
      const run = await addRun(ids, { trigger: "first_look" });
      await runJob(run.id);
      expect((await runRow(run.id)).status).toBe("quiet");
    });

    it("still skips a manual run on a paused loop", async () => {
      const ids = await setup();
      await prisma.loop.update({ where: { id: ids.loopId }, data: { status: "paused" } });
      const run = await addRun(ids, { trigger: "manual" });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "skipped_paused",
        error: LOOP_PAUSED_SKIP,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("skips a First look run on a loop the system paused", async () => {
      const ids = await setup();
      await prisma.loop.update({
        where: { id: ids.loopId },
        data: { status: "paused_by_system" },
      });
      const run = await addRun(ids, { trigger: "first_look" });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "skipped_paused",
        error: LOOP_PAUSED_SKIP,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("skips as blocked when the project hit its daily run cap", async () => {
      const ids = await setup();
      for (let i = 0; i < LOOP_LIMITS.runsPerProjectPerDay; i++) {
        await addRun(ids, { status: "quiet", withTurn: true });
      }
      const run = await addRun(ids);
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "skipped_blocked",
        error: LOOP_DAILY_CAP_SKIP,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("starts a First look run in a project that hit its daily run cap", async () => {
      const ids = await setup();
      for (let i = 0; i < LOOP_LIMITS.runsPerProjectPerDay; i++) {
        await addRun(ids, { status: "quiet", withTurn: true });
      }
      const run = await addRun(ids, { trigger: "first_look" });
      await runJob(run.id);
      expect((await runRow(run.id)).status).toBe("quiet");
    });

    it("still counts a deleted loop's runs toward the project's daily cap", async () => {
      const ids = await setup();
      for (let i = 0; i < LOOP_LIMITS.runsPerProjectPerDay; i++) {
        await addRun(ids, { status: "quiet", withTurn: true });
      }
      const deleted = await loopRow(ids.loopId);
      await prisma.$transaction((tx) => deleteLoopKeepingDetector(tx, deleted));
      expect(await prisma.loopRun.count({ where: { projectId: ids.projectId } })).toBe(0);

      const recreated = await addLoop(ids, "Tool errors");
      const run = await addRun(recreated);
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "skipped_blocked",
        error: LOOP_DAILY_CAP_SKIP,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("counts a running run that already wrote its loop turn once", async () => {
      const ids = await setup();
      // 23 of 24 used: 22 finished runs and one still running in its turn.
      for (let i = 0; i < LOOP_LIMITS.runsPerProjectPerDay - 2; i++) {
        await addRun(ids, { status: "quiet", withTurn: true });
      }
      await addRun(ids, { status: "running", withTurn: true });
      const other = await addLoop(ids, "Slow lookups");
      const last = await addRun(other);
      await runJob(last.id);
      expect((await runRow(last.id)).status).toBe("quiet");

      const over = await addRun(other);
      await runJob(over.id);
      expect(await runRow(over.id)).toMatchObject({
        status: "skipped_blocked",
        error: LOOP_DAILY_CAP_SKIP,
      });
    });

    it("counts a running run toward the daily cap before it has its session", async () => {
      const ids = await setup();
      for (let i = 0; i < LOOP_LIMITS.runsPerProjectPerDay; i++) {
        await addRun(ids, { status: "running" });
      }
      const run = await addRun(ids);
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "skipped_blocked",
        error: LOOP_DAILY_CAP_SKIP,
      });
    });

    it("does not count runs that failed before calling the agent toward the daily cap", async () => {
      const ids = await setup();
      for (let i = 0; i < LOOP_LIMITS.runsPerProjectPerDay; i++) {
        await addRun(ids, { status: "failed" });
      }
      const run = await addRun(ids);
      await runJob(run.id);
      expect((await runRow(run.id)).status).toBe("quiet");
    });
  });

  describe("the model", () => {
    it("fails a run whose BYOK provider is missing, without calling the agent", async () => {
      const ids = await setup({ loop: { model: "gpt-5", provider: "my-openai", source: "byok" } });
      const run = await addRun(ids, { trigger: "schedule" });
      mocks.resolveProjectModel.mockResolvedValue({ error: "BYOK provider is gone" });
      await runJob(run.id);
      const after = await runRow(run.id);
      expect(after).toMatchObject({ status: "failed", error: "BYOK provider is gone" });
      // Started, then failed with no session: it counts against neither the plan nor the cap.
      expect(after.startedAt).toBeInstanceOf(Date);
      expect(after.sessionId).toBeNull();
      expect(after.finishedAt).toBeInstanceOf(Date);
      // It still fails where the user sees it, on the failure streak.
      expect((await loopRow(ids.loopId)).failureStreak).toBe(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("fails the run, instead of leaving it running, when its model cannot be resolved", async () => {
      const ids = await setup({ loop: { model: "gpt-5", provider: "p", source: "system" } });
      const run = await addRun(ids);
      mocks.resolveProjectModel.mockRejectedValue(new Error("unknown adapter\nstack..."));
      await runJob(run.id);
      const after = await runRow(run.id);
      expect(after).toMatchObject({ status: "failed", error: "unknown adapter", sessionId: null });
      expect(after.finishedAt).toBeInstanceOf(Date);
      expect((await loopRow(ids.loopId)).lastRunAt).toBeInstanceOf(Date);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("uses the loop's own model when it has one", async () => {
      const ids = await setup({
        loop: { model: "gpt-5", provider: "my-openai", source: "byok" },
        project: { rcaModel: "m", rcaProvider: "p", rcaSource: "system" },
      });
      await runJob((await addRun(ids)).id);
      expect(mocks.resolveProjectModel).toHaveBeenCalledWith(
        "gpt-5",
        "my-openai",
        "byok",
        ids.workspaceId,
      );
    });

    it("falls back to the project's Agent model when the loop has none", async () => {
      const ids = await setup({
        project: { rcaModel: "m", rcaProvider: "p", rcaSource: "system" },
      });
      await runJob((await addRun(ids)).id);
      expect(mocks.resolveProjectModel).toHaveBeenCalledWith("m", "p", "system", ids.workspaceId);
    });

    it("records the agent service's default model when neither the loop nor the project names one", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      mocks.resolveProjectModel.mockResolvedValue(null);
      agentAnswers({
        modelUsed: { model: "claude-opus-4-8", provider: "anthropic", source: "system" },
      });
      await runJob(run.id);

      // No model was sent: the agent picked its default, and said which.
      const runBody = JSON.parse(fetchMock.mock.calls[1]![1].body);
      expect(runBody).not.toHaveProperty("model");
      expect((await runRow(run.id)).metadata).toMatchObject({
        model: "claude-opus-4-8",
        provider: "anthropic",
        source: "system",
      });
    });

    it("records the model it asked for when the turn never started", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      agentAnswers({ status: "error", summary: null, error: "boom", modelUsed: null });
      await runJob(run.id);

      expect((await runRow(run.id)).metadata).toMatchObject({
        model: "claude-sonnet",
        provider: "anthropic",
        source: "system",
      });
    });
  });

  describe("the agent call", () => {
    it("creates the session, calls the loop-runs route and finishes quiet", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      await runJob(run.id);

      const [sessionUrl, sessionInit] = fetchMock.mock.calls[0]!;
      expect(sessionUrl).toMatch(new RegExp(`/api/v1/projects/${ids.projectId}/sessions$`));
      expect(JSON.parse(sessionInit.body)).toEqual({ title: `[Loop] Tool errors #${run.seq}` });
      const [runUrl, runInit] = fetchMock.mock.calls[1]!;
      expect(runUrl).toMatch(new RegExp(`/api/v1/projects/${ids.projectId}/loop-runs/${run.id}$`));
      expect(JSON.parse(runInit.body)).toEqual({
        sessionId: lastSessionId,
        model: "claude-sonnet",
        providerName: "anthropic",
        source: "system",
        deadlineMs: 20 * 60_000,
      });
      expect(runInit.signal).toBeInstanceOf(AbortSignal);

      const after = await runRow(run.id);
      expect(after).toMatchObject({
        status: "quiet",
        sessionId: lastSessionId,
        summary: "Nothing recurring in the last 24 hours.",
        tracesRead: 7,
        error: null,
        findingKeys: [],
        metadata: {
          model: "claude-sonnet",
          provider: "anthropic",
          source: "system",
          toolCalls: 12,
          agentStatus: "submitted",
        },
      });
      expect(Number(after.costUsd)).toBeCloseTo(0.42);
      expect(after.startedAt).toBeInstanceOf(Date);
      expect(after.finishedAt).toBeInstanceOf(Date);
      expect((await loopRow(ids.loopId)).lastRunAt).toBeInstanceOf(Date);
    });

    it("marks a First look run's session unmetered, and not a manual run's", async () => {
      const ids = await setup();
      const firstLook = await addRun(ids, { trigger: "first_look" });
      await runJob(firstLook.id);
      const firstSession = (await runRow(firstLook.id)).sessionId!;
      const manual = await addRun(ids, { trigger: "manual" });
      await runJob(manual.id);
      const manualSession = (await runRow(manual.id)).sessionId!;

      const metered = async (id: string) =>
        (await prisma.aISession.findUniqueOrThrow({ where: { id } })).metered;
      expect(await metered(firstSession)).toBe(false);
      expect(await metered(manualSession)).toBe(true);
    });

    it("retries a reclaimed run in its first try's session, so the run counts once", async () => {
      vi.stubEnv("ENABLE_BILLING", "true");
      const ids = await setup({ plan: "free" });
      // The first try's agent replied before its worker died; the reclaim put
      // the run back to pending as its second attempt.
      const run = await addRun(ids, { withTurn: true });
      await writeReply(run.sessionId!, ids.workspaceId);
      await prisma.loopRun.update({ where: { id: run.id }, data: { attempts: 2 } });
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (target: string, init?: RequestInit) => {
        const res = await answer(target, init);
        if (!target.endsWith("/sessions")) {
          await writeReply(JSON.parse(String(init?.body)).sessionId, ids.workspaceId);
        }
        return res;
      });

      await runJob(run.id);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetchMock.mock.calls[0]![1].body).sessionId).toBe(run.sessionId);
      expect(await runRow(run.id)).toMatchObject({ status: "quiet", sessionId: run.sessionId });
      expect(await countFreeLoopRunsUsed(prisma, ids.workspaceId)).toBe(1);
      const dayAgo = new Date(Date.now() - 24 * 3_600_000);
      expect(await countProjectLoopRunsSince(prisma, ids.projectId, dayAgo)).toBe(1);
    });

    it("finishes timed_out when our own abort fires", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      fetchMock.mockImplementation(async (target: string) => {
        if (target.endsWith("/sessions")) return createSession(target);
        throw new DOMException("The operation timed out.", "TimeoutError");
      });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "timed_out",
        error: "The run did not finish within 20 minutes.",
      });
    });

    it("fails with a short public message on a non-2xx answer", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      fetchMock.mockImplementation(async (target: string) => {
        if (target.endsWith("/sessions")) return createSession(target);
        return new Response("Traceback (most recent call last):\n  secret", { status: 502 });
      });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "failed",
        error: "The agent service failed to run this loop (HTTP 502).",
      });
    });

    it("fails the run without calling the agent when its session cannot be created", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      fetchMock.mockImplementation(async () => new Response("down", { status: 503 }));
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "failed",
        error: "Failed to create the loop session: HTTP 503",
        sessionId: null,
      });
      expect(fetchMock.mock.calls.map(([target]) => String(target))).not.toContainEqual(
        expect.stringContaining("/loop-runs/"),
      );
    });

    it("gives the session create its own short timeout, and fails the run when it fires", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      // The session's timer fires at once; any other keeps its real length.
      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) =>
          ms === LOOP_SESSION_TIMEOUT_MS
            ? AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError"))
            : realTimeout(ms),
        );
      // A hung agent service: the request settles only when its signal aborts.
      fetchMock.mockImplementation(
        (_target: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            const signal = init.signal!;
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason));
          }),
      );

      await runJob(run.id);

      expect(timeout).toHaveBeenCalledWith(LOOP_SESSION_TIMEOUT_MS);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await runRow(run.id)).toMatchObject({
        status: "failed",
        error: LOOP_SESSION_TIMEOUT_ERROR,
        sessionId: null,
      });
    });

    it.each([
      ["direct", "false"],
      ["durable", "true"],
    ])(
      "does not link a session once the run moved to another attempt (%s)",
      async (_mode, durable) => {
        vi.stubEnv("LOOP_DURABLE_EXECUTION", durable);
        const ids = await setup();
        // First look: a session it links is marked unmetered, so an unguarded link would show.
        const run = await addRun(ids, { trigger: "first_look" });
        const answer = fetchMock.getMockImplementation()!;
        // A reclaim moves the run to its next attempt while the session is created.
        fetchMock.mockImplementation(async (target: string, init: RequestInit) => {
          const res = await answer(target, init);
          if (target.endsWith("/sessions")) {
            await prisma.loopRun.update({
              where: { id: run.id },
              data: { attempts: { increment: 1 } },
            });
          }
          return res;
        });
        const errors = vi.mocked(console.error);

        try {
          await runJob(run.id);
        } finally {
          vi.stubEnv("LOOP_DURABLE_EXECUTION", undefined);
        }

        expect(errors).toHaveBeenCalledWith(
          `[Loops] run=${run.id} failed:`,
          expect.objectContaining({ message: "Loop attempt is no longer current" }),
        );
        expect(await runRow(run.id)).toMatchObject({
          status: "running",
          attempts: 2,
          sessionId: null,
          finishedAt: null,
          error: null,
        });
        const session = await prisma.aISession.findUniqueOrThrow({ where: { id: lastSessionId! } });
        expect(session.metered).toBe(true);
        expect(await prisma.loopRunAttempt.findUnique({ where: { runId: run.id } })).toBeNull();
        expect(fetchMock.mock.calls.map(([target]) => String(target))).not.toContainEqual(
          expect.stringContaining("/loop-runs/"),
        );
      },
    );

    it("records the agent's outcome: a failed answer fails the run", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      agentAnswers({ status: "error", summary: null, error: "Provider refused\nstack..." });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({ status: "failed", error: "Provider refused" });
    });
  });

  describe("findings", () => {
    const findings = [
      {
        key: "tool-timeouts",
        title: "Tool calls time out",
        covers: "Traces where a tool call times out and the agent carries on.",
        summary: "Three traces hit the 30s tool timeout.",
        traceIds: ["t1", "t2"],
      },
      {
        key: "wrong-city",
        title: "Wrong city booked",
        covers: "Bookings for a different city than asked.",
        summary: "One booking went to Paris, Texas.",
        traceIds: ["t1"],
      },
    ];

    /** The findings a run accepted and has not published yet, if any. */
    async function pendingOf(runId: string) {
      const { metadata } = await runRow(runId);
      return (metadata as Record<string, unknown> | null)?.[PENDING_FINDINGS_KEY] as
        | { findings: unknown[] }
        | undefined;
    }

    it("accepts the findings, publishes them as hits of the loop's detector, and clears them", async () => {
      const ids = await setup();
      const { detectorId } = await loopRow(ids.loopId);
      const run = await addRun(ids);
      agentAnswers({ findings });
      await runJob(run.id);
      const row = await runRow(run.id);
      expect(row).toMatchObject({
        status: "succeeded",
        findingKeys: ["tool-timeouts", "wrong-city"],
        summary: "Nothing recurring in the last 24 hours.",
        error: null,
      });
      expect(row.metadata).toMatchObject({ model: "claude-sonnet", toolCalls: 12 });
      expect(await pendingOf(run.id)).toBeUndefined();
      expect(mocks.writeDetectorFinding).toHaveBeenCalledTimes(3);
      expect(mocks.writeDetectorRun).toHaveBeenCalledTimes(3);
      for (const [row] of mocks.writeDetectorRun.mock.calls) {
        expect(row).toMatchObject({ detectorId, projectId: ids.projectId });
      }
      expect(mocks.enqueueSignalHits).toHaveBeenCalledTimes(1);
    });

    it("stays quiet without findings", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      agentAnswers({ findings: [] });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({ status: "quiet", findingKeys: [] });
      expect(await pendingOf(run.id)).toBeUndefined();
      expect(mocks.enqueueSignalHits).not.toHaveBeenCalled();
    });

    it("keeps the findings pending when some writes fail, until the tick republishes them", async () => {
      const ids = await setup();
      const { detectorId } = await loopRow(ids.loopId);
      const run = await addRun(ids);
      agentAnswers({ findings });
      // t2 of tool-timeouts and t1 of wrong-city fail; t1 of tool-timeouts lands.
      const lands = loopFindingRunId(ids.projectId, "t1", detectorId, "tool-timeouts");
      mocks.writeDetectorRun.mockImplementation(async (row: { runId: string }) => {
        if (row.runId !== lands) throw new Error("Backend API error 500");
      });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "succeeded",
        findingKeys: ["tool-timeouts", "wrong-city"],
        error: null,
      });
      expect(await pendingOf(run.id)).toMatchObject({ findings });
      // The hit that landed is enqueued now.
      expect(mocks.enqueueSignalHits).toHaveBeenCalledTimes(1);

      mocks.writeDetectorRun.mockReset().mockResolvedValue(undefined);
      expect(await publishLoopFindings(run.id)).toBe(true);
      expect(await pendingOf(run.id)).toBeUndefined();
      expect(mocks.writeDetectorRun).toHaveBeenCalledTimes(3);
      expect(mocks.enqueueSignalHits).toHaveBeenCalledTimes(2);
    });

    it("fails a run whose agent answer does not match the contract", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      agentAnswers({ findings: [{ ...findings[0]!, key: "Not Kebab" }] });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "failed",
        error: "The agent service answered with a result this worker cannot read.",
      });
      expect(mocks.writeDetectorRun).not.toHaveBeenCalled();
    });

    it("fails a manual run that returns more than findingsPerRun findings", async () => {
      const ids = await setup();
      const run = await addRun(ids, { trigger: "manual" });
      const over = Array.from({ length: LOOP_LIMITS.findingsPerRun + 1 }, (_, i) => ({
        ...findings[0]!,
        key: `problem-${i + 1}`,
      }));
      agentAnswers({ findings: over });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "failed",
        error: "The agent service answered with a result this worker cannot read.",
      });
      expect(mocks.writeDetectorRun).not.toHaveBeenCalled();
    });

    it("accepts more than findingsPerRun findings from a First look run", async () => {
      const ids = await setup();
      const run = await addRun(ids, { trigger: "first_look" });
      const many = Array.from({ length: LOOP_LIMITS.findingsPerRun + 2 }, (_, i) => ({
        ...findings[0]!,
        key: `problem-${i + 1}`,
      }));
      agentAnswers({ findings: many });
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "succeeded",
        findingKeys: many.map((f) => f.key),
      });
    });

    it("loses nothing when the backend times out after the accept: the tick publishes later", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      agentAnswers({ findings });
      mocks.writeDetectorFinding.mockRejectedValue(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      );
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "succeeded",
        findingKeys: ["tool-timeouts", "wrong-city"],
        error: null,
        summary: "Nothing recurring in the last 24 hours.",
      });
      expect(await pendingOf(run.id)).toMatchObject({ findings });
      expect(mocks.writeDetectorRun).not.toHaveBeenCalled();
      expect(mocks.enqueueSignalHits).not.toHaveBeenCalled();

      mocks.writeDetectorFinding.mockReset().mockResolvedValue(undefined);
      expect(await publishLoopFindings(run.id)).toBe(true);
      expect(await pendingOf(run.id)).toBeUndefined();
      expect(mocks.writeDetectorRun).toHaveBeenCalledTimes(3);
      expect(mocks.enqueueSignalHits).toHaveBeenCalledTimes(1);
    });

    it("publishes after a crash between the accept and the publish", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      agentAnswers({ findings });
      mocks.crashBeforePublish = true;
      await runJob(run.id);
      expect(await runRow(run.id)).toMatchObject({
        status: "succeeded",
        findingKeys: ["tool-timeouts", "wrong-city"],
      });
      expect(await pendingOf(run.id)).toMatchObject({ findings });
      expect(mocks.writeDetectorFinding).not.toHaveBeenCalled();

      mocks.crashBeforePublish = false;
      expect(await publishLoopFindings(run.id)).toBe(true);
      expect(await pendingOf(run.id)).toBeUndefined();
      expect(mocks.writeDetectorRun).toHaveBeenCalledTimes(3);
      expect(mocks.enqueueSignalHits).toHaveBeenCalledTimes(1);
    });

    it("accepts and publishes nothing when the run is reclaimed while the agent works", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      agentAnswers({ findings });
      const answer = fetchMock.getMockImplementation()!;
      // The tick reclaims the run mid-call and its retry is already running.
      fetchMock.mockImplementation(async (target: string, init: RequestInit) => {
        if (!target.endsWith("/sessions")) {
          await prisma.loopRun.update({
            where: { id: run.id },
            data: { attempts: { increment: 1 } },
          });
        }
        return answer(target, init);
      });
      await runJob(run.id);
      expect(mocks.writeDetectorFinding).not.toHaveBeenCalled();
      expect(mocks.writeDetectorRun).not.toHaveBeenCalled();
      expect(mocks.enqueueSignalHits).not.toHaveBeenCalled();
      expect(await runRow(run.id)).toMatchObject({
        status: "running",
        attempts: 2,
        finishedAt: null,
        findingKeys: [],
        metadata: null,
      });
    });

    it("accepts and publishes nothing when the run already finished while the agent works", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      agentAnswers({ findings });
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (target: string, init: RequestInit) => {
        if (!target.endsWith("/sessions")) {
          await prisma.loopRun.update({
            where: { id: run.id },
            data: { status: "timed_out", error: "reclaimed", finishedAt: new Date() },
          });
        }
        return answer(target, init);
      });
      await runJob(run.id);
      expect(mocks.writeDetectorFinding).not.toHaveBeenCalled();
      expect(mocks.writeDetectorRun).not.toHaveBeenCalled();
      expect(mocks.enqueueSignalHits).not.toHaveBeenCalled();
      expect(await runRow(run.id)).toMatchObject({
        status: "timed_out",
        error: "reclaimed",
        findingKeys: [],
        metadata: null,
      });
    });

    it("records nothing for a run that failed", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      agentAnswers({ status: "no_summary", summary: null, findings });
      await runJob(run.id);
      expect((await runRow(run.id)).status).toBe("failed");
      expect(mocks.writeDetectorRun).not.toHaveBeenCalled();
    });
  });

  describe("an empty window", () => {
    it("skips the run without calling the agent", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      mocks.windowHasTraces.mockResolvedValue(false);
      await runJob(run.id);

      expect(mocks.windowHasTraces).toHaveBeenCalledWith(ids.projectId, 24);
      expect(fetchMock).not.toHaveBeenCalled();
      const after = await runRow(run.id);
      expect(after).toMatchObject({
        status: "skipped_no_traces",
        error: noTracesSkip(24),
        sessionId: null,
        summary: null,
      });
      expect(after.startedAt).toBeInstanceOf(Date);
      expect(after.finishedAt).toBeInstanceOf(Date);
      // It did not run: the Loop's last run stays as it was.
      expect((await loopRow(ids.loopId)).lastRunAt).toBeNull();
    });

    it("leaves a scheduled loop's failure streak alone", async () => {
      const ids = await setup({ loop: { failureStreak: LOOP_LIMITS.failureStreakToPause - 1 } });
      mocks.windowHasTraces.mockResolvedValue(false);
      for (let i = 0; i < 3; i++) {
        await runJob((await addRun(ids, { trigger: "schedule" })).id);
      }
      expect(await loopRow(ids.loopId)).toMatchObject({
        failureStreak: LOOP_LIMITS.failureStreakToPause - 1,
        status: "active",
      });
    });

    it("does not count toward the daily cap", async () => {
      const ids = await setup();
      for (let i = 0; i < LOOP_LIMITS.runsPerProjectPerDay; i++) {
        await addRun(ids, { status: "skipped_no_traces" });
      }
      const run = await addRun(ids);
      await runJob(run.id);
      expect((await runRow(run.id)).status).toBe("quiet");
    });

    it("skips a run whose BYOK provider is missing, without resolving its model", async () => {
      const ids = await setup({
        loop: {
          model: "gpt-5",
          provider: "my-openai",
          source: "byok",
          failureStreak: LOOP_LIMITS.failureStreakToPause - 1,
        },
      });
      mocks.resolveProjectModel.mockResolvedValue({ error: "BYOK provider is gone" });
      mocks.windowHasTraces.mockResolvedValue(false);
      const run = await addRun(ids, { trigger: "schedule" });
      await runJob(run.id);
      const after = await runRow(run.id);
      expect(after).toMatchObject({
        status: "skipped_no_traces",
        error: noTracesSkip(24),
        sessionId: null,
      });
      expect(after.metadata).toMatchObject({ model: null, provider: null, source: null });
      expect(mocks.resolveProjectModel).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await loopRow(ids.loopId)).toMatchObject({
        failureStreak: LOOP_LIMITS.failureStreakToPause - 1,
        status: "active",
      });
    });

    it("calls the agent when the check itself fails", async () => {
      const ids = await setup();
      const run = await addRun(ids);
      mocks.windowHasTraces.mockRejectedValue(new Error("Backend down"));
      await runJob(run.id);
      expect((await runRow(run.id)).status).toBe("quiet");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("failure streak", () => {
    it("pauses a loop after five failed scheduled runs", async () => {
      const ids = await setup();
      agentAnswers({ status: "no_summary", summary: null });
      for (let i = 1; i <= LOOP_LIMITS.failureStreakToPause; i++) {
        await runJob((await addRun(ids, { trigger: "schedule" })).id);
        const loop = await loopRow(ids.loopId);
        expect(loop.failureStreak).toBe(i);
        expect(loop.status).toBe(
          i < LOOP_LIMITS.failureStreakToPause ? "active" : "paused_by_system",
        );
      }
    });

    it("does not count manual failures, and a quiet scheduled run resets it", async () => {
      const ids = await setup({ loop: { failureStreak: 4 } });
      agentAnswers({ status: "no_summary", summary: null });
      await runJob((await addRun(ids, { trigger: "manual" })).id);
      expect(await loopRow(ids.loopId)).toMatchObject({ failureStreak: 4, status: "active" });

      agentAnswers({});
      await runJob((await addRun(ids, { trigger: "schedule" })).id);
      expect((await loopRow(ids.loopId)).failureStreak).toBe(0);
    });
  });
});
