import { describe, it, expect, vi, beforeEach } from "vitest";

// One transaction client for the service's reads and writes; the root client
// carries only the audit row, written after the transaction commits.
const { tx, root, listWorkspaceModels, billing } = vi.hoisted(() => ({
  tx: {
    project: { findUnique: vi.fn() },
    workspaceMember: { findUnique: vi.fn() },
    loop: { findFirst: vi.fn(), count: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    loopRun: { findFirst: vi.fn(), findMany: vi.fn(), aggregate: vi.fn(), create: vi.fn() },
    aIMessage: { groupBy: vi.fn() },
    detector: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    $queryRaw: vi.fn(),
  },
  root: { auditLog: { create: vi.fn() }, loop: { findFirst: vi.fn() } },
  listWorkspaceModels: vi.fn(),
  billing: { enabled: true },
}));
vi.mock("@traceroot/core", async (importOriginal) => {
  const { detectorModelProblem, LOOP_MODEL_FIELDS } =
    await importOriginal<typeof import("@traceroot/core")>();
  return {
    prisma: {
      $transaction: (fn: (t: unknown) => unknown) => fn(tx),
      auditLog: root.auditLog,
      loop: root.loop,
    },
    Role: { VIEWER: "VIEWER", MEMBER: "MEMBER", ADMIN: "ADMIN" },
    hasMinRole: (userRole: string, minRole: string) =>
      ["VIEWER", "MEMBER", "ADMIN"].indexOf(userRole) >=
      ["VIEWER", "MEMBER", "ADMIN"].indexOf(minRole),
    PlanType: { FREE: "free", STARTER: "starter", PRO: "pro" },
    isBillingEnabled: () => billing.enabled,
    isLoopRunBlocked: (plan: string, runsUsed: number) =>
      billing.enabled && plan === "free" && runsUsed >= 30,
    detectorModelProblem,
    LOOP_MODEL_FIELDS,
    listWorkspaceModels,
  };
});
import { createLoop, deleteLoop, requestLoopRun, setLoopStatus, updateLoop } from "./loops";
import {
  LOOP_INSTRUCTIONS_REQUIRED,
  LOOP_LIMITS,
  LOOP_NAME_TAKEN,
  LOOP_RUN_IN_PROGRESS,
  LOOP_RUN_PAUSED,
  LOOP_RUN_PLAN_BLOCKED,
  LOOP_TEMPLATES,
} from "@traceroot/core/loops/pure";

const provenance = { transport: "ui" as const };
const base = { actorUserId: "u1", projectId: "p1", provenance };
const at = new Date("2026-11-11T10:00:00Z");

function loopRow(over: Record<string, unknown> = {}) {
  return {
    id: "l1",
    projectId: "p1",
    detectorId: "d1",
    name: "Daily review",
    template: null,
    instructions: "look for timeouts",
    scheduleKind: "daily",
    intervalHours: null,
    weekday: null,
    hour: 9,
    timezone: "UTC",
    status: "active",
    dryRun: false,
    model: null,
    provider: null,
    source: null,
    lookbackHours: 24,
    nextRunAt: at,
    lastRunAt: null,
    failureStreak: 3,
    createdBy: "u1",
    createTime: at,
    updateTime: at,
    detector: { enableRca: false },
    ...over,
  };
}

/** The hidden detector's RCA setting, read with every Loop the service answers. */
const withDetector = { detector: { select: { enableRca: true } } };

function mockAccess(role = "MEMBER") {
  tx.project.findUnique.mockResolvedValue({ workspaceId: "w1", deleteTime: null });
  tx.workspaceMember.findUnique.mockResolvedValue({ role });
}

/** A duck-typed Prisma unique violation on `target`. */
const p2002 = (target: string | string[]) =>
  Object.assign(new Error("dup"), { code: "P2002", meta: { target } });

const newLoop = {
  name: "Daily review",
  instructions: "look for timeouts",
  schedule: { kind: "daily" as const, hour: 9, timezone: "UTC" },
};

beforeEach(() => {
  vi.resetAllMocks();
  mockAccess();
  tx.loop.count.mockResolvedValue(0);
  tx.detector.create.mockResolvedValue({ id: "d1" });
  tx.loop.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
    loopRow({ ...data, id: "l1" }),
  );
  root.auditLog.create.mockResolvedValue({});
  billing.enabled = true;
  listWorkspaceModels.mockResolvedValue({ systemModels: [], byokProviders: [] });
});

describe("createLoop", () => {
  it("creates the Loop and its hidden detector together and audits once", async () => {
    const result = await createLoop({ ...base, body: newLoop });
    expect(result).toMatchObject({
      ok: true,
      created: true,
      data: { id: "l1", name: "Daily review" },
    });
    const { data } = tx.detector.create.mock.calls[0][0];
    expect(data.name).toBe(`loop:${data.id}`);
    expect(tx.detector.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        owner: "loop",
        template: "loop",
        enabled: false,
        enableRca: false,
        enableSignals: true,
        projectId: "p1",
      }),
      select: { id: true },
    });
    expect(tx.loop.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        detectorId: "d1",
        scheduleKind: "daily",
        hour: 9,
        timezone: "UTC",
        dryRun: false,
      }),
      include: withDetector,
    });
    expect(root.auditLog.create).toHaveBeenCalledTimes(1);
    expect(root.auditLog.create.mock.calls[0][0].data).toMatchObject({
      operation: "create_loop",
      resourceType: "loop",
      resourceId: "l1",
      transport: "ui",
    });
  });

  it("writes enableRca to the hidden detector and answers it", async () => {
    tx.loop.create.mockImplementationOnce(async ({ data }: { data: Record<string, unknown> }) =>
      loopRow({ ...data, id: "l1", detector: { enableRca: true } }),
    );
    const result = await createLoop({ ...base, body: { ...newLoop, enableRca: true } });
    expect(result).toMatchObject({ ok: true, data: { enableRca: true } });
    expect(tx.detector.create.mock.calls[0][0].data.enableRca).toBe(true);
    expect(root.auditLog.create.mock.calls[0][0].data.summary).toMatchObject({ enableRca: true });
  });

  it("gives a Loop without a template the 30-day default lookback", async () => {
    expect(LOOP_LIMITS.defaultLookbackHours).toBe(720);
    await createLoop({ ...base, body: newLoop });
    expect(tx.loop.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ template: null, lookbackHours: 720 }),
      include: withDetector,
    });
  });

  it.each(LOOP_TEMPLATES.map((t) => t.id))(
    "gives a %s Loop the 30-day default lookback",
    async (template) => {
      await createLoop({
        ...base,
        body: {
          name: "T",
          template,
          instructions: "the template's prompt",
          schedule: newLoop.schedule,
        },
      });
      expect(tx.loop.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          template,
          instructions: "the template's prompt",
          lookbackHours: 720,
        }),
        include: withDetector,
      });
    },
  );

  it("stores a lookback given on create as given", async () => {
    await createLoop({
      ...base,
      body: { ...newLoop, template: "coding-agents", lookbackHours: 36 },
    });
    expect(tx.loop.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ template: "coding-agents", lookbackHours: 36 }),
      include: withDetector,
    });
  });

  it("hides a project the actor cannot see and refuses a viewer", async () => {
    tx.workspaceMember.findUnique.mockResolvedValueOnce(null);
    expect(await createLoop({ ...base, body: newLoop })).toEqual({
      ok: false,
      status: 404,
      error: "Project not found",
    });
    mockAccess("VIEWER");
    expect(await createLoop({ ...base, body: newLoop })).toMatchObject({ ok: false, status: 403 });
    expect(tx.loop.create).not.toHaveBeenCalled();
  });

  it("answers 400 with the first problem of an invalid body", async () => {
    // A route body is untyped JSON: one may leave the instructions out.
    const result = await createLoop({ ...base, body: { name: "x", schedule: newLoop.schedule } });
    expect(result).toEqual({ ok: false, status: 400, error: LOOP_INSTRUCTIONS_REQUIRED });
    expect(tx.loop.create).not.toHaveBeenCalled();
  });

  it("refuses a templated Loop with blank instructions", async () => {
    const result = await createLoop({
      ...base,
      body: {
        name: "T",
        template: "coding-agents",
        instructions: "  ",
        schedule: newLoop.schedule,
      },
    });
    expect(result).toEqual({ ok: false, status: 400, error: LOOP_INSTRUCTIONS_REQUIRED });
    expect(tx.loop.create).not.toHaveBeenCalled();
  });

  it("refuses a sixth Loop in the project", async () => {
    tx.loop.count.mockResolvedValue(5);
    expect(await createLoop({ ...base, body: newLoop })).toEqual({
      ok: false,
      status: 409,
      error: "A project can have at most 5 loops",
    });
  });

  it("checks a BYOK provider against the workspace's models", async () => {
    const result = await createLoop({
      ...base,
      body: { ...newLoop, source: "byok", provider: "gone", model: "m" },
    });
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      error: expect.stringMatching(/^provider "gone" is not an enabled model provider/),
    });
    expect(listWorkspaceModels).toHaveBeenCalledWith("w1", { db: tx });
    expect(tx.loop.create).not.toHaveBeenCalled();
  });

  it("does not read the workspace's models for the default model choice", async () => {
    await createLoop({ ...base, body: newLoop });
    expect(listWorkspaceModels).not.toHaveBeenCalled();
  });

  it("answers 409 when the name is taken, whichever name index tripped", async () => {
    // The hidden detector is created first, so a taken Loop name usually trips its index.
    tx.detector.create.mockRejectedValueOnce(p2002(["project_id", "name"]));
    expect(await createLoop({ ...base, body: newLoop })).toEqual({
      ok: false,
      status: 409,
      error: LOOP_NAME_TAKEN,
    });
  });

  it("rethrows a P2002 on an index other than a name", async () => {
    tx.loop.create.mockRejectedValueOnce(p2002("uq_loop_detector"));
    await expect(createLoop({ ...base, body: newLoop })).rejects.toThrow("dup");
    expect(root.loop.findFirst).not.toHaveBeenCalled();
  });
});

describe("updateLoop", () => {
  beforeEach(() => {
    tx.loop.findFirst.mockResolvedValue(loopRow());
    tx.loop.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
      loopRow(data),
    );
  });

  it("writes nothing and audits nothing when the patch changes nothing", async () => {
    const result = await updateLoop({
      ...base,
      loopId: "l1",
      patch: { dryRun: false, name: "Daily review" },
      provenance,
    });
    expect(result).toMatchObject({ ok: true, changed: [] });
    expect(tx.loop.update).not.toHaveBeenCalled();
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects an empty patch and a missing Loop", async () => {
    expect(await updateLoop({ ...base, loopId: "l1", patch: {}, provenance })).toMatchObject({
      ok: false,
      status: 400,
    });
    tx.loop.findFirst.mockResolvedValueOnce(null);
    expect(
      await updateLoop({ ...base, loopId: "nope", patch: { dryRun: true }, provenance }),
    ).toEqual({
      ok: false,
      status: 404,
      error: "Loop not found",
    });
  });

  it("recomputes the next run when the schedule changes", async () => {
    const result = await updateLoop({
      ...base,
      loopId: "l1",
      patch: { schedule: { kind: "interval", intervalHours: 6 } },
      provenance,
    });
    expect(result).toMatchObject({ ok: true, changed: ["schedule"] });
    const data = tx.loop.update.mock.calls[0][0].data;
    expect(data).toMatchObject({
      scheduleKind: "interval",
      intervalHours: 6,
      hour: null,
      timezone: null,
    });
    expect(data.nextRunAt).toBeInstanceOf(Date);
  });

  it("answers a rename onto a taken name with 409", async () => {
    tx.loop.update.mockRejectedValueOnce(p2002("uq_loop_project_name"));
    expect(
      await updateLoop({ ...base, loopId: "l1", patch: { name: "Weekly review" }, provenance }),
    ).toEqual({ ok: false, status: 409, error: LOOP_NAME_TAKEN });
  });

  it("leaves the hidden detector's name alone when the Loop is renamed", async () => {
    tx.loop.update.mockResolvedValueOnce(loopRow({ name: "Weekly review" }));
    await updateLoop({ ...base, loopId: "l1", patch: { name: "Weekly review" }, provenance });
    expect(tx.detector.update).not.toHaveBeenCalled();
  });

  it("writes a changed enableRca to the hidden detector before the Loop", async () => {
    tx.loop.update.mockImplementationOnce(async ({ data }: { data: Record<string, unknown> }) =>
      loopRow({ ...data, detector: { enableRca: true } }),
    );
    const result = await updateLoop({
      ...base,
      loopId: "l1",
      patch: { enableRca: true },
      provenance,
    });
    expect(result).toMatchObject({ ok: true, changed: ["enable_rca"], data: { enableRca: true } });
    expect(tx.detector.update).toHaveBeenCalledWith({
      where: { id: "d1" },
      data: { enableRca: true },
    });
    expect(tx.detector.update.mock.invocationCallOrder[0]).toBeLessThan(
      tx.loop.update.mock.invocationCallOrder[0],
    );
    const update = tx.loop.update.mock.calls[0][0];
    expect(update.data).not.toHaveProperty("enableRca");
    expect(update.include).toEqual(withDetector);
    expect(tx.loop.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ include: withDetector }),
    );
  });

  it("writes nothing when enableRca is unchanged", async () => {
    tx.loop.findFirst.mockResolvedValue(loopRow({ detector: { enableRca: true } }));
    const result = await updateLoop({
      ...base,
      loopId: "l1",
      patch: { enableRca: true },
      provenance,
    });
    expect(result).toMatchObject({ ok: true, changed: [], data: { enableRca: true } });
    expect(tx.detector.update).not.toHaveBeenCalled();
    expect(tx.loop.update).not.toHaveBeenCalled();
  });

  it("will not blank a templated Loop's instructions", async () => {
    tx.loop.findFirst.mockResolvedValue(loopRow({ template: "coding-agents" }));
    expect(
      await updateLoop({ ...base, loopId: "l1", patch: { instructions: "" }, provenance }),
    ).toEqual({ ok: false, status: 400, error: LOOP_INSTRUCTIONS_REQUIRED });
    expect(tx.loop.update).not.toHaveBeenCalled();
  });

  it("checks a provider-only change against the workspace's models", async () => {
    tx.loop.findFirst.mockResolvedValue(loopRow({ model: "m", provider: "mine", source: "byok" }));
    listWorkspaceModels.mockResolvedValue({
      systemModels: [],
      byokProviders: [{ provider: "mine", models: [{ id: "m" }] }],
    });
    expect(
      await updateLoop({ ...base, loopId: "l1", patch: { provider: "gone" }, provenance }),
    ).toMatchObject({ ok: false, status: 400, error: expect.stringContaining('"gone"') });
    expect(tx.loop.update).not.toHaveBeenCalled();
  });

  it("refuses moving a BYOK model to the system source", async () => {
    tx.loop.findFirst.mockResolvedValue(loopRow({ model: "m", provider: "mine", source: "byok" }));
    expect(
      await updateLoop({ ...base, loopId: "l1", patch: { source: "system" }, provenance }),
    ).toMatchObject({
      ok: false,
      status: 400,
      error: expect.stringMatching(/^model "m" is not a system model/),
    });
    expect(tx.loop.update).not.toHaveBeenCalled();
  });

  it("clears the model fields when the patch sends them empty", async () => {
    tx.loop.findFirst.mockResolvedValue(loopRow({ model: "m", provider: "p", source: "byok" }));
    await updateLoop({
      ...base,
      loopId: "l1",
      patch: { model: "", provider: null, source: null },
      provenance,
    });
    expect(tx.loop.update.mock.calls[0][0].data).toMatchObject({
      model: null,
      provider: null,
      source: null,
    });
  });
});

describe("setLoopStatus", () => {
  it("pauses an active Loop, audits who paused it, and leaves the schedule alone", async () => {
    tx.loop.findFirst.mockResolvedValue(loopRow());
    tx.loop.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
      loopRow(data),
    );
    const result = await setLoopStatus({ ...base, loopId: "l1", action: "pause" });
    expect(result).toMatchObject({
      ok: true,
      changed: ["status"],
      data: { status: "paused" },
    });
    expect(tx.loop.update.mock.calls[0][0].data).not.toHaveProperty("nextRunAt");
    expect(tx.loop.update.mock.calls[0][0].include).toEqual(withDetector);
    expect(result).toMatchObject({ data: { enableRca: false } });
    expect(root.auditLog.create.mock.calls[0][0].data).toMatchObject({
      actorUserId: "u1",
      operation: "pause_loop",
    });
  });

  it("resumes: clears the streak and counts the next run from now", async () => {
    tx.loop.findFirst.mockResolvedValue(loopRow({ status: "paused_by_system", failureStreak: 5 }));
    tx.loop.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
      loopRow(data),
    );
    const result = await setLoopStatus({ ...base, loopId: "l1", action: "resume" });
    expect(result).toMatchObject({
      ok: true,
      data: { status: "active", failureStreak: 0 },
    });
    expect(tx.loop.update.mock.calls[0][0].data.nextRunAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("is a no-op when the Loop is already in the target state", async () => {
    tx.loop.findFirst.mockResolvedValue(loopRow({ status: "paused" }));
    expect(await setLoopStatus({ ...base, loopId: "l1", action: "pause" })).toMatchObject({
      ok: true,
      changed: [],
    });
    expect(tx.loop.update).not.toHaveBeenCalled();
  });
});

describe("deleteLoop", () => {
  it("requires a reason", async () => {
    expect(await deleteLoop({ ...base, loopId: "l1", reason: "x" })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(tx.loop.delete).not.toHaveBeenCalled();
  });

  it("deletes the Loop, keeps its detector with its RCA off, then audits", async () => {
    tx.loop.findFirst.mockResolvedValue(loopRow());
    const result = await deleteLoop({ ...base, loopId: "l1", reason: "No longer needed" });
    expect(result).toMatchObject({ ok: true, data: { id: "l1", name: "Daily review" } });
    expect(tx.loop.delete).toHaveBeenCalledWith({ where: { id: "l1" } });
    expect(tx.detector.delete).not.toHaveBeenCalled();
    expect(tx.detector.update).toHaveBeenCalledWith({
      where: { id: "d1" },
      data: { enableRca: false },
    });
    expect(root.auditLog.create.mock.calls[0][0].data).toMatchObject({ operation: "delete_loop" });
  });
});

describe("requestLoopRun", () => {
  beforeEach(() => {
    tx.project.findUnique.mockResolvedValue({
      workspaceId: "w1",
      deleteTime: null,
      workspace: { billingPlan: "free" },
    });
    tx.$queryRaw.mockResolvedValue([{ id: "l1", name: "Daily review", status: "active" }]);
    tx.aIMessage.groupBy.mockResolvedValue([]);
    tx.loopRun.findMany.mockResolvedValue([]);
    tx.loopRun.aggregate.mockResolvedValue({ _max: { seq: 2 } });
    tx.loopRun.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "r3",
      ...data,
      createTime: at,
      attempts: 1,
      findingKeys: [],
      tracesRead: 0,
      costUsd: null,
    }));
  });

  it("inserts a pending manual run with the next sequence number", async () => {
    tx.loopRun.findFirst.mockResolvedValue(null);
    const result = await requestLoopRun({ ...base, loopId: "l1" });
    expect(result).toMatchObject({
      ok: true,
      data: { id: "r3", seq: 3, status: "pending", trigger: "manual" },
    });
    expect(root.auditLog.create.mock.calls[0][0].data).toMatchObject({ operation: "run_loop" });
  });

  it("refuses while a run is pending or running", async () => {
    tx.loopRun.findFirst.mockResolvedValue({ id: "r2" });
    expect(await requestLoopRun({ ...base, loopId: "l1" })).toEqual({
      ok: false,
      status: 409,
      error: LOOP_RUN_IN_PROGRESS,
    });
    expect(tx.loopRun.create).not.toHaveBeenCalled();
  });

  it("refuses a paused Loop, by a person or by the system", async () => {
    for (const status of ["paused", "paused_by_system"]) {
      tx.$queryRaw.mockResolvedValue([{ id: "l1", name: "Daily review", status }]);
      expect(await requestLoopRun({ ...base, loopId: "l1" })).toEqual({
        ok: false,
        status: 409,
        error: LOOP_RUN_PAUSED,
      });
    }
    expect(tx.loopRun.create).not.toHaveBeenCalled();
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  // The plan's runs used, as Postgres reads them: one row per session the agent
  // replied in, and the runs running now.
  const used = (replied: number, running: { sessionId: string | null }[] = []) => {
    tx.aIMessage.groupBy.mockResolvedValue(
      Array.from({ length: replied }, (_, i) => ({ sessionId: `s${i}` })),
    );
    tx.loopRun.findMany.mockResolvedValue(running);
  };
  const onPlan = (billingPlan: string) =>
    tx.project.findUnique.mockResolvedValue({
      workspaceId: "w1",
      deleteTime: null,
      workspace: { billingPlan },
    });

  it("refuses once a Free workspace has used its plan's loop runs, counted live", async () => {
    used(30);
    expect(await requestLoopRun({ ...base, loopId: "l1" })).toEqual({
      ok: false,
      status: 409,
      error: LOOP_RUN_PLAN_BLOCKED,
    });
    expect(tx.aIMessage.groupBy).toHaveBeenCalledWith({
      by: ["sessionId"],
      where: expect.objectContaining({ workspaceId: "w1", kind: "loop" }),
    });
    expect(tx.loopRun.create).not.toHaveBeenCalled();
  });

  it("counts a running run that has not replied yet, but a replied one only once", async () => {
    used(29, [{ sessionId: null }]);
    expect(await requestLoopRun({ ...base, loopId: "l1" })).toMatchObject({
      error: LOOP_RUN_PLAN_BLOCKED,
    });
    used(29, [{ sessionId: "s0" }]);
    tx.loopRun.findFirst.mockResolvedValue(null);
    expect(await requestLoopRun({ ...base, loopId: "l1" })).toMatchObject({ ok: true });
  });

  it.each(["starter", "pro"])("runs on a %s plan whatever it has used", async (plan) => {
    onPlan(plan);
    used(40);
    tx.loopRun.findFirst.mockResolvedValue(null);
    expect(await requestLoopRun({ ...base, loopId: "l1" })).toMatchObject({
      ok: true,
      data: { status: "pending", trigger: "manual" },
    });
    expect(tx.aIMessage.groupBy).not.toHaveBeenCalled();
  });

  it("runs on Free past the cap when billing is off", async () => {
    billing.enabled = false;
    used(40);
    tx.loopRun.findFirst.mockResolvedValue(null);
    expect(await requestLoopRun({ ...base, loopId: "l1" })).toMatchObject({ ok: true });
    expect(tx.aIMessage.groupBy).not.toHaveBeenCalled();
  });

  it("answers 404 for another project's Loop, or one deleted before the lock", async () => {
    tx.$queryRaw.mockResolvedValue([]);
    expect(await requestLoopRun({ ...base, loopId: "l9" })).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(tx.loopRun.create).not.toHaveBeenCalled();
  });
});

/** A duck-typed Prisma "record to update/delete not found". */
const p2025 = () => Object.assign(new Error("gone"), { code: "P2025" });
const LOOP_NOT_FOUND = { ok: false, status: 404, error: "Loop not found" };

describe("a Loop deleted mid-write, and other write failures", () => {
  beforeEach(() => {
    tx.loop.findFirst.mockResolvedValue(loopRow());
  });

  it("updateLoop answers 404 when the row is gone, and rethrows anything else", async () => {
    const call = () => updateLoop({ ...base, loopId: "l1", patch: { dryRun: true }, provenance });
    tx.loop.update.mockRejectedValueOnce(p2025());
    expect(await call()).toEqual(LOOP_NOT_FOUND);
    tx.loop.update.mockRejectedValueOnce(new Error("connection lost"));
    await expect(call()).rejects.toThrow("connection lost");
    // A name collision without a rename is not a 409.
    tx.loop.update.mockRejectedValueOnce(p2002("uq_loop_project_name"));
    await expect(call()).rejects.toThrow("dup");
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("setLoopStatus answers 404 when the row is gone, and rethrows anything else", async () => {
    tx.loop.update.mockRejectedValueOnce(p2025());
    expect(await setLoopStatus({ ...base, loopId: "l1", action: "pause" })).toEqual(LOOP_NOT_FOUND);
    tx.loop.update.mockRejectedValueOnce(new Error("connection lost"));
    await expect(setLoopStatus({ ...base, loopId: "l1", action: "pause" })).rejects.toThrow(
      "connection lost",
    );
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("deleteLoop answers 404 when the row is gone, and rethrows anything else", async () => {
    const call = () => deleteLoop({ ...base, loopId: "l1", reason: "No longer needed" });
    tx.loop.delete.mockRejectedValueOnce(p2025());
    expect(await call()).toEqual(LOOP_NOT_FOUND);
    tx.loop.delete.mockRejectedValueOnce(new Error("connection lost"));
    await expect(call()).rejects.toThrow("connection lost");
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("requestLoopRun answers 404 when the row is gone, and rethrows anything else", async () => {
    tx.project.findUnique.mockResolvedValue({
      workspaceId: "w1",
      deleteTime: null,
      workspace: { billingPlan: "free" },
    });
    tx.$queryRaw.mockResolvedValue([{ id: "l1", name: "Daily review", status: "active" }]);
    tx.aIMessage.groupBy.mockResolvedValue([]);
    tx.loopRun.findMany.mockResolvedValue([]);
    tx.loopRun.findFirst.mockResolvedValue(null);
    tx.loopRun.aggregate.mockResolvedValue({ _max: { seq: 2 } });
    tx.loopRun.create.mockRejectedValueOnce(p2025());
    expect(await requestLoopRun({ ...base, loopId: "l1" })).toEqual(LOOP_NOT_FOUND);
    tx.loopRun.create.mockRejectedValueOnce(new Error("connection lost"));
    await expect(requestLoopRun({ ...base, loopId: "l1" })).rejects.toThrow("connection lost");
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });
});

describe("updateLoop's template and model fields", () => {
  beforeEach(() => {
    tx.loop.findFirst.mockResolvedValue(loopRow());
    tx.loop.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
      loopRow(data),
    );
  });

  it("sets and clears the template", async () => {
    const template = "coding-agents";
    expect(
      await updateLoop({ ...base, loopId: "l1", patch: { template }, provenance }),
    ).toMatchObject({ ok: true, changed: ["template"] });
    expect(tx.loop.update.mock.calls[0][0].data).toMatchObject({ template });

    tx.loop.findFirst.mockResolvedValue(loopRow({ template }));
    await updateLoop({ ...base, loopId: "l1", patch: { template: null }, provenance });
    expect(tx.loop.update.mock.calls[1][0].data).toMatchObject({ template: null });
  });

  it("takes the system source with the default model", async () => {
    expect(
      await updateLoop({ ...base, loopId: "l1", patch: { source: "system" }, provenance }),
    ).toMatchObject({ ok: true, changed: ["source"] });
    expect(tx.loop.update.mock.calls[0][0].data).toMatchObject({ source: "system" });
  });
});
