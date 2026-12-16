import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@traceroot/core";
import { resolveRecipients } from "../../../notifications/digest-recipients.js";
import { sendEmail } from "../../../notifications/email.js";
import { flushSignalDigest } from "../digest.js";

// Exercise the migration and the actual digest; only the outgoing mail is intercepted.
vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const url = process.env.TEST_DATABASE_URL;
  return url
    ? { ...actual, prisma: new actual.PrismaClient({ datasources: { db: { url } } }) }
    : actual;
});
vi.mock("../../../notifications/email.js", () => ({ sendEmail: vi.fn(async () => true) }));

describe.skipIf(!process.env.TEST_DATABASE_URL)("membership and the next Signal digest", () => {
  const workspaceIds = [randomUUID(), randomUUID()];
  const userId = randomUUID();
  const email = `${userId}@example.com`;
  const oncall = "oncall@example.com";

  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it("drops only the departed membership, including for a digest pending before removal", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test"); // enables Signal grouping; the digest makes no model calls
    await prisma.user.create({ data: { id: userId, email } });
    const [first, second] = await Promise.all(
      workspaceIds.map(async (workspaceId, i) => {
        const memberId = randomUUID();
        await prisma.workspace.create({
          data: {
            id: workspaceId,
            name: workspaceId,
            members: { create: { id: memberId, userId, role: "MEMBER" } },
          },
        });
        const project = await prisma.project.create({
          data: {
            id: randomUUID(),
            workspaceId,
            name: "Test",
            alertConfig: {
              create: {
                autoRecipientMemberId: memberId,
                autoRecipientEmail: email,
                emailAddresses: i === 0 ? [oncall] : [],
              },
            },
            detectors: {
              create: {
                name: "Failure",
                template: "failure",
                prompt: "Find failures",
                outputSchema: {},
              },
            },
          },
          include: { detectors: true },
        });
        await prisma.signal.create({
          data: {
            projectId: project.id,
            detectorId: project.detectors[0].id,
            title: "Test signal",
            criteriaCovers: "Test summary",
            criteriaExcludes: "",
            anchorText: "",
            anchorEmbedding: [],
            hitCount: 1,
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
          },
        });
        return { projectId: project.id, memberId };
      }),
    );
    expect((await resolveRecipients(first.projectId))?.emailAddresses).toEqual([email, oncall]);

    await prisma.workspaceMember.delete({ where: { id: first.memberId } });
    await flushSignalDigest(first.projectId);
    await flushSignalDigest(second.projectId);
    expect(vi.mocked(sendEmail).mock.calls.map(([message]) => message.to)).toEqual([
      [oncall],
      [email],
    ]);

    await prisma.workspaceMember.create({
      data: { id: randomUUID(), workspaceId: workspaceIds[0], userId, role: "MEMBER" },
    });
    expect((await resolveRecipients(first.projectId))?.emailAddresses).toEqual([oncall]);
  });
});
