/**
 * First look's one-time email against a real Postgres with the migrations
 * applied: the claim's conditional jsonb write races the way two replicas
 * would, and the opt-out is read from the users' onboarding rows. The
 * recipients and the SMTP send are faked. Skipped unless
 * TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test db.test
 *
 * Every timestamp sits in mid-2000, apart from the other suites' rows, so the
 * sender here reads only this file's runs.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma, type Prisma } from "@traceroot/core";
import { createLoopWithDetector, createRun } from "@traceroot/core/loops";
import {
  FIRST_LOOK_EMAIL_GIVE_UP_MS,
  recipientKey,
  sendFirstLookEmail,
  sendFirstLookEmails,
} from "../first-look-email.js";

import {
  flushSignalDigest,
  loadDigestInput,
  planSignalDigest,
  sweepSignalDigests,
} from "../../ee/signals/digest.js";

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const url = process.env.TEST_DATABASE_URL;
  return url
    ? { ...actual, prisma: new actual.PrismaClient({ datasources: { db: { url } } }) }
    : actual;
});

const mocks = vi.hoisted(() => ({
  resolveRecipients: vi.fn(),
  sendEmail: vi.fn(),
  enqueue: vi.fn(),
  webhook: vi.fn(),
}));
vi.mock("../../ee/signals/webhook.js", () => ({ deliverSignalWebhook: mocks.webhook }));
vi.mock("../../notifications/digest-schedule.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../notifications/digest-schedule.js")>()),
  getDigestQueue: () => ({ add: mocks.enqueue }),
}));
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
    await prisma.workspace.delete({ where: { id: ids.workspace } });
    await prisma.userOnboarding.deleteMany({ where: { userId: { in: [ids.owner, ids.out] } } });
    await prisma.user.deleteMany({ where: { id: { in: [ids.owner, ids.out] } } });
    await prisma.$disconnect();
  });
  afterEach(async () => {
    await prisma.signal.deleteMany({ where: { projectId: ids.project } });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    vi.stubEnv("FIRST_LOOK_EMAIL_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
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
    mocks.webhook.mockClear();
  });

  it("sends a run once when two senders race, and keeps the rest of its metadata", async () => {
    const loop = await newLoop();
    const run = await finishedRun(loop.id);
    const outcomes = await Promise.all([
      sendFirstLookEmail(run.id, NOW),
      sendFirstLookEmail(run.id, NOW),
    ]);
    expect(outcomes.sort()).toEqual(["sent", "taken"]);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const { metadata } = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(metadata).toMatchObject({
      agentStatus: "submitted",
      firstLookEmail: "sent",
      firstLookEmailTo: [recipientKey(OWNER)],
    });
    expect(JSON.stringify(metadata)).not.toContain(OWNER);
    // Only the user who did not unsubscribe gets it.
    expect(mocks.sendEmail.mock.calls[0][0].to).toEqual([OWNER]);
  });

  it("links to this run even when no Signals are available", async () => {
    const loop = await newLoop();
    const run = await finishedRun(loop.id);
    expect(await sendFirstLookEmail(run.id, NOW)).toBe("sent");
    expect(mocks.sendEmail.mock.calls[0][0].text).toContain(
      `/projects/${ids.project}/loops/${loop.id}?report=${run.id}`,
    );
  });

  it("skips the run when every recipient unsubscribed from product email", async () => {
    const loop = await newLoop();
    const run = await finishedRun(loop.id);
    mocks.resolveRecipients.mockResolvedValueOnce({ projectName: "p", emailAddresses: [OUT] });
    expect(await sendFirstLookEmail(run.id, NOW)).toBe("skipped");
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(await markOf(run.id)).toBe("skipped");
  });

  it("returns a run whose send threw to pending, then skips one with no recipients", async () => {
    const loop = await newLoop();
    const run = await finishedRun(loop.id);
    mocks.sendEmail.mockRejectedValueOnce(new Error("smtp down"));
    expect(await sendFirstLookEmail(run.id, NOW)).toBe("retry");
    expect(await markOf(run.id)).toBe("pending");
    mocks.resolveRecipients.mockResolvedValueOnce(null);
    expect(await sendFirstLookEmail(run.id, NOW)).toBe("skipped");
    expect(await markOf(run.id)).toBe("skipped");
  });

  it("gives up at once on a permanent rejection, and after three passing failures", async () => {
    const loop = await newLoop();
    const rejected = await finishedRun(loop.id);
    mocks.sendEmail.mockRejectedValueOnce(Object.assign(new Error("550"), { responseCode: 550 }));
    expect(await sendFirstLookEmail(rejected.id, NOW)).toBe("gave_up");
    expect(await markOf(rejected.id)).toBe("gave_up");

    const flaky = await finishedRun(loop.id);
    mocks.sendEmail.mockRejectedValue(new Error("timeout"));
    expect(await sendFirstLookEmail(flaky.id, NOW)).toBe("retry");
    expect(await sendFirstLookEmail(flaky.id, NOW)).toBe("retry");
    expect(await sendFirstLookEmail(flaky.id, NOW)).toBe("gave_up");
    const { metadata } = await prisma.loopRun.findUniqueOrThrow({ where: { id: flaky.id } });
    expect(metadata).toMatchObject({ firstLookEmail: "gave_up", firstLookEmailAttempts: 3 });
  });

  it("counts both expired jobs completed by concurrent batch workers", async () => {
    const loop = await newLoop();
    const finishedAt = new Date(NOW.getTime() - FIRST_LOOK_EMAIL_GIVE_UP_MS - MIN);
    await finishedRun(loop.id, { finishedAt });
    await finishedRun(loop.id, {
      finishedAt,
      metadata: { firstLookEmail: "sending", firstLookEmailUntil: NOW.getTime() - MIN },
    });
    expect((await sendFirstLookEmails(NOW)).gave_up).toBe(2);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("expires old work and delivers without waiting for Signal publication", async () => {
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
    expect(a.sent + b.sent).toBe(3);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(3);
    expect(await markOf(stale.id)).toBe("gave_up");
    expect(await markOf(fresh.id)).toBe("sent");
    expect(await markOf(publishing.id)).toBe("sent");
    expect(
      (await prisma.loopRun.findUniqueOrThrow({ where: { id: publishing.id } })).metadata,
    ).toMatchObject({ pendingFindings: { findings: [] } });
    expect(await markOf(due.id)).toBe("sent");
  });

  it("keeps paused work, orders tied rows by id and leaves live leases alone", async () => {
    const loop = await newLoop();
    const a = await finishedRun(loop.id);
    const b = await finishedRun(loop.id);
    const [first, second] = [a.id, b.id].sort();
    const retry = await finishedRun(loop.id, {
      metadata: { firstLookEmail: "pending", firstLookEmailAttempts: 1 },
    });
    const sending = await finishedRun(loop.id, {
      metadata: {
        firstLookEmail: "sending",
        firstLookEmailUntil: NOW.getTime() + 10,
        firstLookEmailLease: "other",
      },
    });
    vi.stubEnv("FIRST_LOOK_EMAIL_ENABLED", "false");
    expect((await sendFirstLookEmails(NOW)).sent).toBe(0);
    vi.stubEnv("FIRST_LOOK_EMAIL_ENABLED", "true");
    expect((await sendFirstLookEmails(NOW, 1)).sent).toBe(1);
    expect(await markOf(first!)).toBe("sent");
    expect(await markOf(second!)).toBe("pending");
    expect(await markOf(retry.id)).toBe("pending");
    expect((await sendFirstLookEmails(NOW)).sent).toBe(2);
    expect(await markOf(sending.id)).toBe("sending");
    expect((await sendFirstLookEmails(new Date(NOW.getTime() + 11))).sent).toBe(1);
    expect(await markOf(sending.id)).toBe("sent");
  });

  it("delivers the saved review when publishing gave up without clearing its error", async () => {
    const loop = await newLoop();
    const run = await finishedRun(loop.id);
    await prisma.loopRun.update({
      where: { id: run.id },
      data: { error: "Publication incomplete" },
    });
    expect((await sendFirstLookEmails(NOW)).sent).toBe(1);
    expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      error: "Publication incomplete",
    });
  });

  it("does not suppress digest items when the review lists only part of the findings", async () => {
    const loop = await newLoop();
    const run = await finishedRun(loop.id, { findingKeys: ["a", "b", "c", "d", "e", "f"] });
    expect(await sendFirstLookEmail(run.id, NOW)).toBe("sent");
    const { metadata } = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(metadata).toMatchObject({ firstLookEmailDelivered: [recipientKey(OWNER)] });
    expect(metadata).not.toHaveProperty("firstLookEmailTo");
  });

  const signal = (detectorId: string, groupKey: string, at = new Date(NOW.getTime() - 10 * MIN)) =>
    prisma.signal.create({
      data: {
        projectId: ids.project,
        detectorId,
        title: groupKey,
        criteriaCovers: "covers",
        criteriaExcludes: "excludes",
        anchorText: "anchor",
        groupKey,
        firstSeenAt: at,
        lastSeenAt: at,
        hitCount: 1,
      },
    });

  it.each([550, 451])("no repeat sweep after filtered %i", async (code) => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const loop = await newLoop();
    await finishedRun(loop.id, {
      metadata: {
        firstLookEmail: "sent",
        firstLookEmailKeys: ["no-session-ids"],
        firstLookEmailTo: [recipientKey(OWNER)],
      },
    });
    const item = await signal(loop.detectorId, "loop:no-session-ids");
    const readers = code === 451 ? [OUT, "retry@example.test"] : [OUT];
    mocks.resolveRecipients.mockResolvedValue({
      projectName: "p",
      emailAddresses: [OWNER, ...readers],
      webhook: { url: "https://example.test/hook", encryptedSecret: "enc" },
    });
    if (code === 451) mocks.sendEmail.mockResolvedValueOnce(true);
    mocks.sendEmail.mockRejectedValue({ responseCode: code });
    const due = item.updateTime.getTime() + 60 * MIN;
    const sweep = async (now: number) => {
      mocks.enqueue.mockClear();
      await sweepSignalDigests(prisma, now);
      return mocks.enqueue.mock.calls.some(([, job]) => job.projectId === ids.project);
    };
    expect(await sweep(due)).toBe(true);
    await flushSignalDigest(ids.project, due, prisma);
    expect(mocks.sendEmail.mock.calls.map(([mail]) => mail.to)).toEqual(readers.map((r) => [r]));
    expect(await sweep(due + MIN)).toBe(false);
    expect(await sweep(due + 2 * MIN)).toBe(false);
    expect(await flushSignalDigest(ids.project, due + 2 * MIN, prisma)).toBeNull();
    expect(mocks.sendEmail).toHaveBeenCalledTimes(readers.length);
    expect(mocks.webhook).toHaveBeenCalledTimes(1);
    expect(mocks.webhook.mock.calls[0][0].items).toMatchObject([{ signalId: item.id }]);
  });

  it("leaves a sent First look run's new signals out of the digest email for whom it reached", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const marked = await newLoop();
    const unmarked = await newLoop();
    const gaveUp = await newLoop();
    const pending = await newLoop();
    const sent = await finishedRun(marked.id, {
      metadata: {
        agentStatus: "submitted",
        firstLookEmail: "pending",
        firstLookEmailKeys: ["no-session-ids"],
      },
    });
    expect(await sendFirstLookEmail(sent.id, NOW)).toBe("sent");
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
    const covered = await signal(marked.detectorId, "loop:no-session-ids");
    const otherKey = await signal(marked.detectorId, "loop:slow-search");
    const otherLoop = await signal(unmarked.detectorId, "loop:no-session-ids");
    const notEmailed = await signal(gaveUp.detectorId, "loop:no-session-ids");
    const notYet = await signal(pending.detectorId, "loop:no-session-ids");

    const plan = planSignalDigest(await loadDigestInput(prisma, ids.project));
    expect(plan.items.map((i) => i.signalId).sort()).toEqual(
      [covered.id, otherKey.id, otherLoop.id, notEmailed.id, notYet.id].sort(),
    );
    expect(plan.emailOmitted).toEqual([
      { signalId: covered.id, recipientKeys: [recipientKey(OWNER)] },
    ]);
    // The same stable key is new if only a subsequent run published it.
    await prisma.signal.update({
      where: { id: covered.id },
      data: { firstSeenAt: NOW, lastSeenAt: NOW },
    });
    expect(planSignalDigest(await loadDigestInput(prisma, ids.project)).emailOmitted).toEqual([]);
  });
});
