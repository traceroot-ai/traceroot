import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { LoopRunTrigger } from "@traceroot/core/loops";

// The Postgres CI job supplies an isolated, migrated database.
const databaseUrl = process.env.TEST_DATABASE_URL;

async function setup(trigger: LoopRunTrigger) {
  vi.stubEnv("DATABASE_URL", databaseUrl);
  const { prisma } = await import("@traceroot/core");
  const { FIRST_LOOK, createLoopWithDetector, deleteLoopKeepingDetector } =
    await import("@traceroot/core/loops");
  const { firstLoopTarget } = await import("./first-loop");
  const userId = randomUUID();
  const workspaceId = randomUUID();
  const projectId = `project/${userId}`;
  const now = new Date();
  const automatic = trigger === "first_look";
  onTestFinished(async () => {
    await prisma.loop.deleteMany({ where: { projectId } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
    vi.unstubAllEnvs();
  });
  await prisma.user.create({ data: { id: userId, email: `${userId}@example.test`, name: "Test" } });
  await prisma.workspace.create({
    data: {
      id: workspaceId,
      name: "Test workspace",
      members: { create: { id: randomUUID(), userId, role: "MEMBER" } },
      projects: {
        create: {
          id: projectId,
          name: "Test",
          firstTraceReceiveTime: now,
          firstLookTime: automatic ? now : null,
        },
      },
    },
  });
  const loop = await prisma.$transaction((tx) =>
    createLoopWithDetector(tx, {
      projectId,
      createdBy: automatic ? FIRST_LOOK.actor : userId,
      name: "Test Loop",
      status: automatic ? "paused" : "active",
      instructions: "Check recent traces",
      schedule: { kind: "interval", intervalHours: 24 },
      template: null,
      dryRun: false,
      lookbackHours: 24,
      model: null,
      provider: null,
      source: null,
      now,
    }),
  );
  return {
    prisma,
    workspaceId,
    projectId,
    loopId: loop.id,
    target: () => firstLoopTarget(userId, now, "https://app.example"),
    remove: () => prisma.$transaction((tx) => deleteLoopKeepingDetector(tx, loop)),
  };
}

describe.skipIf(!databaseUrl)("first Loop invitation history", () => {
  it.each(["manual", "schedule", "first_look"] as const)(
    "remembers a failed %s run after deletion even when no session was created",
    async (trigger) => {
      const { prisma, projectId, loopId, target, remove } = await setup(trigger);
      const now = new Date();
      await prisma.loopRun.create({
        data: {
          projectId,
          loopId,
          trigger,
          seq: 1,
          status: "failed",
          slotAt: trigger === "schedule" ? now : null,
          startedAt: now,
          finishedAt: now,
          error: "unknown adapter",
          sessionId: null,
        },
      });
      expect(await target()).toBeUndefined();
      await remove();
      expect(await prisma.loopRun.count({ where: { projectId } })).toBe(0);
      expect(await prisma.aISession.count({ where: { projectId } })).toBe(0);
      expect(await target()).toBeUndefined();
    },
  );

  it("keeps a project eligible if the deleted Loop never ran", async () => {
    const { target, remove } = await setup("manual");
    expect((await target())?.kind).toBe("single");
    await remove();
    expect((await target())?.kind).toBe("new");
  });

  it("recognizes a completed First look and retained unmetered messages", async () => {
    const { prisma, workspaceId, projectId, loopId, target, remove } = await setup("first_look");
    const session = await prisma.aISession.create({
      data: {
        projectId,
        workspaceId,
        metered: false,
        messages: {
          create: {
            workspaceId,
            kind: "loop",
            turnKind: "loop_execution",
            role: "assistant",
            content: "quiet",
          },
        },
      },
    });
    await prisma.loopRun.create({
      data: {
        projectId,
        loopId,
        seq: 1,
        status: "quiet",
        trigger: "first_look",
        sessionId: session.id,
        finishedAt: new Date(),
      },
    });
    expect(await target()).toBeUndefined();
    await remove();
    expect(await prisma.aIMessage.count({ where: { workspaceId, kind: "loop" } })).toBe(1);
    expect(await target()).toBeUndefined();
    // A Loop deleted before the marker was introduced has only the session.
    await prisma.project.update({ where: { id: projectId }, data: { hasDeletedLoopRuns: false } });
    expect(await target()).toBeUndefined();
  });
});
