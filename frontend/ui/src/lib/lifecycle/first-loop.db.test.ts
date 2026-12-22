import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";

// Use the same throwaway, migrated Postgres as email-preference.db.test.ts.
const databaseUrl = process.env.EMAIL_PREFERENCE_TEST_DATABASE_URL;

it.skipIf(!databaseUrl)(
  "links a completed First Look retry and respects Loop history",
  async () => {
    vi.stubEnv("DATABASE_URL", databaseUrl);
    const { prisma } = await import("@traceroot/core");
    const { FIRST_LOOK } = await import("@traceroot/core/loops");
    const { firstLoopTarget } = await import("./first-loop");
    const userId = randomUUID();
    const workspaceId = randomUUID();
    const projectId = `project/${userId}`;
    const loopId = `look/${userId}`;
    const now = new Date();
    const target = () => firstLoopTarget(userId, now, "https://app.example");
    const createLoop = (id: string, createdBy: string, status: string) =>
      prisma.loop.create({
        data: {
          id,
          createdBy,
          status,
          userTouchTime: null,
          name: id,
          instructions: "Check recent traces",
          scheduleKind: "interval",
          intervalHours: 24,
          project: { connect: { id: projectId } },
          detector: {
            create: {
              projectId,
              name: `loop:${id}`,
              owner: "loop",
              template: "loop",
              prompt: "",
              outputSchema: [],
              enabled: false,
            },
          },
        },
      });

    try {
      await prisma.user.create({
        data: { id: userId, email: `${userId}@example.test`, name: "Test" },
      });
      await prisma.workspace.create({
        data: {
          id: workspaceId,
          name: "Test workspace",
          members: { create: { id: randomUUID(), userId, role: "MEMBER" } },
          projects: {
            create: { id: projectId, name: "Test", firstTraceReceiveTime: now, firstLookTime: now },
          },
        },
      });
      const manual = await createLoop(randomUUID(), userId, "active");
      expect((await target())?.kind).toBe("single");
      await prisma.loopRun.create({
        data: { projectId, loopId: manual.id, seq: 1, trigger: "manual" },
      });
      expect(await target()).toBeUndefined();
      await prisma.loop.delete({ where: { id: manual.id } });

      await createLoop(loopId, FIRST_LOOK.actor, "paused");
      for (const [seq, status] of [
        [1, "failed"],
        [2, "quiet"],
      ] as const) {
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
                content: status,
              },
            },
          },
        });
        await prisma.loopRun.create({
          data: {
            id: `run/${seq}/${userId}`,
            projectId,
            loopId,
            seq,
            status,
            trigger: "first_look",
            sessionId: session.id,
            finishedAt: now,
            summary: status === "quiet" ? "No new issues in the recent traces." : null,
          },
        });
      }
      const base = `https://app.example/projects/project%2F${userId}/loops`;
      expect(await target()).toEqual({
        kind: "first_look",
        url: `${base}/look%2F${userId}?run=run%2F2%2F${userId}`,
        setupUrl: `${base}/new?from=next-steps`,
      });

      // Only the unmetered sessions and their messages survive deletion.
      await prisma.loop.delete({ where: { id: loopId } });
      expect(await prisma.aIMessage.count({ where: { workspaceId, kind: "loop" } })).toBe(2);
      expect(await target()).toBeUndefined();
    } finally {
      await prisma.loop.deleteMany({ where: { projectId } });
      await prisma.workspace.deleteMany({ where: { id: workspaceId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
      vi.unstubAllEnvs();
    }
  },
);
