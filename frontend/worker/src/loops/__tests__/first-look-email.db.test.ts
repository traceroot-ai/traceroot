/**
 * First look's one-time email against a real Postgres with the migrations
 * applied: the claim's conditional jsonb write races the way two replicas
 * would, and the digest reads the mark to leave First look's signals out of
 * its email, and the opt-out is read from the users' onboarding rows. The
 * recipients and the SMTP send are faked. Skipped unless
 * TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test db.test
 *
 * Every timestamp sits in mid-2000, apart from the other suites' rows, so the
 * sender here reads only this file's runs.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma, type Prisma } from "@traceroot/core";
import { createLoopWithDetector, createRun } from "@traceroot/core/loops";
import {
  FIRST_LOOK_EMAIL_GIVE_UP_MS,
  sendFirstLookEmail,
  sendFirstLookEmails,
} from "../first-look-email.js";
import { loadDigestInput, planSignalDigest } from "../../ee/signals/digest.js";

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const url = process.env.TEST_DATABASE_URL;
  return url
    ? { ...actual, prisma: new actual.PrismaClient({ datasources: { db: { url } } }) }
    : actual;
});

const mocks = vi.hoisted(() => ({ resolveRecipients: vi.fn(), sendEmail: vi.fn() }));
vi.mock("../../notifications/digest-recipients.js", () => ({
  resolveRecipients: mocks.resolveRecipients,
}));
vi.mock("../../notifications/email.js", () => ({ sendEmail: mocks.sendEmail }));

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2, 8);
const ids = {
  workspace: `w_fle_${suffix}`,
  project: `p_fle_${suffix}`,
  owner: `u_fle_${suffix}`,
  out: `u_fle_out_${suffix}`,
};
const OWNER = `owner-${suffix}@example.test`;
const OUT = `out-${suffix}@example.test`;

const NOW = new Date("2000-06-15T12:00:00Z");
const MIN = 60_000;

let loopCount = 0;
async function newLoop() {
  loopCount += 1;
  return prisma.$transaction((tx) =>
    createLoopWithDetector(tx, {
      projectId: ids.project,
      createdBy: "u1",
      name: `first look email ${loopCount}`,
      template: null,
      instructions: "look",
      schedule: { kind: "interval", intervalHours: 24 },
      dryRun: false,
      lookbackHours: 720,
      model: null,
      provider: null,
      source: null,
      now: NOW,
    }),
  );
}

async function finishedRun(
  loopId: string,
  over: { finishedAt?: Date; metadata?: Prisma.InputJsonObject; findingKeys?: string[] } = {},
) {
  return prisma.$transaction((tx) =>
    createRun(tx, {
      loopId,
      projectId: ids.project,
      trigger: "first_look",
      status: "succeeded",
      data: {
        finishedAt: over.finishedAt ?? new Date(NOW.getTime() - 10 * MIN),
        summary: "1 fix worth making.\nWhat to fix first:\n1. [Setup] A.\nFix prompt: B.",
        findingKeys: over.findingKeys ?? ["no-session-ids"],
        metadata: over.metadata ?? { agentStatus: "submitted", firstLookEmail: "pending" },
      },
    }),
  );
}

async function markOf(runId: string) {
  const { metadata } = await prisma.loopRun.findUniqueOrThrow({ where: { id: runId } });
  return (metadata as Record<string, unknown>).firstLookEmail;
}

describe.skipIf(!url)("First look email on Postgres", () => {
  beforeAll(async () => {
    await prisma.user.createMany({
      data: [
        { id: ids.owner, email: OWNER, name: "Ada" },
        { id: ids.out, email: OUT, name: "Out" },
      ],
    });
    await prisma.userOnboarding.create({
      data: { userId: ids.out, unsubscribedAt: new Date("2000-06-01T00:00:00Z") },
    });
    await prisma.workspace.create({ data: { id: ids.workspace, name: `fle ${suffix}` } });
    await prisma.project.create({
      data: { id: ids.project, workspaceId: ids.workspace, name: "p" },
    });
  });
  afterAll(async () => {
    await prisma.signal.deleteMany({ where: { projectId: ids.project } });
    await prisma.workspace.delete({ where: { id: ids.workspace } });
    await prisma.userOnboarding.deleteMany({ where: { userId: { in: [ids.owner, ids.out] } } });
    await prisma.user.deleteMany({ where: { id: { in: [ids.owner, ids.out] } } });
    await prisma.$disconnect();
  });
  beforeEach(() => {
    vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", "db-test-secret");
    vi.stubEnv("RESEND_API_KEY", "");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.resolveRecipients.mockReset().mockResolvedValue({
      projectName: "p",
      // Upper case: the address is matched to its user as the unsubscribe page matches it.
      emailAddresses: [OWNER.toUpperCase(), OUT],
    });
    mocks.sendEmail.mockReset().mockResolvedValue(true);
  });

  it("sends a run once when two senders race, and keeps the rest of its metadata", async () => {
    const loop = await newLoop();
    const run = await finishedRun(loop.id);
    const outcomes = await Promise.all([sendFirstLookEmail(run.id), sendFirstLookEmail(run.id)]);
    expect(outcomes.sort()).toEqual(["sent", "taken"]);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const { metadata } = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
    // With who it reached, lowercased, for the signal digest.
    expect(metadata).toEqual({
      agentStatus: "submitted",
      firstLookEmail: "sent",
      firstLookEmailTo: [OWNER.toLowerCase()],
    });
    // Only the user who did not unsubscribe gets it.
    expect(mocks.sendEmail.mock.calls[0][0].to).toEqual([OWNER]);
  });

  it("links its button to the signals of the run's Loop, by the name the claim reads", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const loop = await newLoop();
    const run = await finishedRun(loop.id);
    expect(await sendFirstLookEmail(run.id)).toBe("sent");
    const filters = JSON.stringify([{ field: "loop", op: "in", value: [loop.name] }]);
    expect(mocks.sendEmail.mock.calls[0][0].text).toContain(
      `/projects/${ids.project}/signals?${new URLSearchParams({ filters })}`,
    );
  });

  it("skips the run when every recipient unsubscribed from product email", async () => {
    const loop = await newLoop();
    const run = await finishedRun(loop.id);
    mocks.resolveRecipients.mockResolvedValueOnce({ projectName: "p", emailAddresses: [OUT] });
    expect(await sendFirstLookEmail(run.id)).toBe("skipped");
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(await markOf(run.id)).toBe("skipped");
  });

  it("returns a run whose send threw to pending, then skips one with no recipients", async () => {
    const loop = await newLoop();
    const run = await finishedRun(loop.id);
    mocks.sendEmail.mockRejectedValueOnce(new Error("smtp down"));
    expect(await sendFirstLookEmail(run.id)).toBe("retry");
    expect(await markOf(run.id)).toBe("pending");
    mocks.resolveRecipients.mockResolvedValueOnce(null);
    expect(await sendFirstLookEmail(run.id)).toBe("skipped");
    expect(await markOf(run.id)).toBe("skipped");
  });

  it("gives up at once on a permanent rejection, and after three passing failures", async () => {
    const loop = await newLoop();
    const rejected = await finishedRun(loop.id);
    mocks.sendEmail.mockRejectedValueOnce(Object.assign(new Error("550"), { responseCode: 550 }));
    expect(await sendFirstLookEmail(rejected.id)).toBe("gave_up");
    expect(await markOf(rejected.id)).toBe("gave_up");

    const flaky = await finishedRun(loop.id);
    mocks.sendEmail.mockRejectedValue(new Error("timeout"));
    expect(await sendFirstLookEmail(flaky.id)).toBe("retry");
    expect(await sendFirstLookEmail(flaky.id)).toBe("retry");
    expect(await sendFirstLookEmail(flaky.id)).toBe("gave_up");
    const { metadata } = await prisma.loopRun.findUniqueOrThrow({ where: { id: flaky.id } });
    expect(metadata).toMatchObject({ firstLookEmail: "gave_up", firstLookEmailAttempts: 3 });
  });

  it("gives up after a day, waits out the delay and a pending publish", async () => {
    const loop = await newLoop();
    const stale = await finishedRun(loop.id, {
      finishedAt: new Date(NOW.getTime() - FIRST_LOOK_EMAIL_GIVE_UP_MS - MIN),
    });
    const fresh = await finishedRun(loop.id, { finishedAt: new Date(NOW.getTime() - 30_000) });
    const publishing = await finishedRun(loop.id, {
      metadata: { firstLookEmail: "pending", pendingFindings: { findings: [] } },
    });
    const due = await finishedRun(loop.id);
    const [a, b] = await Promise.all([sendFirstLookEmails(NOW), sendFirstLookEmails(NOW)]);
    expect(a.gave_up + b.gave_up).toBe(1);
    expect(a.sent + b.sent).toBe(1);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(await markOf(stale.id)).toBe("gave_up");
    expect(await markOf(fresh.id)).toBe("pending");
    expect(await markOf(publishing.id)).toBe("pending");
    expect(await markOf(due.id)).toBe("sent");
  });

  it("leaves a sent First look run's new signals out of the digest email for whom it reached", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const marked = await newLoop();
    const unmarked = await newLoop();
    const gaveUp = await newLoop();
    const pending = await newLoop();
    await finishedRun(marked.id, {
      findingKeys: ["no-session-ids"],
      metadata: {
        agentStatus: "submitted",
        firstLookEmail: "sent",
        firstLookEmailTo: [OWNER.toLowerCase()],
      },
    });
    await finishedRun(unmarked.id, {
      findingKeys: ["no-session-ids"],
      metadata: { agentStatus: "submitted" },
    });
    await finishedRun(gaveUp.id, {
      findingKeys: ["no-session-ids"],
      metadata: { agentStatus: "submitted", firstLookEmail: "gave_up" },
    });
    // Not sent yet: it may still give up, so it covers nobody.
    await finishedRun(pending.id, { findingKeys: ["no-session-ids"] });
    const signal = (detectorId: string, groupKey: string) =>
      prisma.signal.create({
        data: {
          projectId: ids.project,
          detectorId,
          title: groupKey,
          criteriaCovers: "covers",
          criteriaExcludes: "excludes",
          anchorText: "anchor",
          groupKey,
          firstSeenAt: NOW,
          lastSeenAt: NOW,
          hitCount: 1,
        },
      });
    const covered = await signal(marked.detectorId, "loop:no-session-ids");
    const otherKey = await signal(marked.detectorId, "loop:slow-search");
    const otherLoop = await signal(unmarked.detectorId, "loop:no-session-ids");
    const notEmailed = await signal(gaveUp.detectorId, "loop:no-session-ids");
    const notYet = await signal(pending.detectorId, "loop:no-session-ids");

    const plan = planSignalDigest(await loadDigestInput(prisma, ids.project));
    expect(plan.items.map((i) => i.signalId).sort()).toEqual(
      [covered.id, otherKey.id, otherLoop.id, notEmailed.id, notYet.id].sort(),
    );
    expect(plan.emailOmitted).toEqual([{ signalId: covered.id, addresses: [OWNER.toLowerCase()] }]);
    vi.unstubAllEnvs();
  });
});
