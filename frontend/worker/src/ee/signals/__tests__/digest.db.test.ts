/**
 * The signal digest's notified-hit count against a real Postgres with the migrations
 * applied, including after trace_ttl_days has deleted a signal's old, already
 * reported hits. Skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test db.test
 *
 * Every timestamp sits in 2000, before any other suite's rows.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@traceroot/core";
import { loadDigestInput, planSignalDigest, recordDigest } from "../digest.js";

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const url = process.env.TEST_DATABASE_URL;
  return url
    ? { ...actual, prisma: new actual.PrismaClient({ datasources: { db: { url } } }) }
    : actual;
});

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2, 8);
const ids = { workspace: `w_digest_${suffix}`, project: `p_digest_${suffix}` };

const NOW = new Date("2000-03-01T10:00:00Z");
const DAY = 24 * 60 * 60_000;
const DETECTOR = "det_digest";

let hitCount = 0;

/** A signal whose hits, seen this many days before NOW, have all been reported. */
async function signalWithReportedHits(name: string, ages: number[]): Promise<string> {
  const id = `sig_${name}_${suffix}`;
  await prisma.signal.create({
    data: {
      id,
      projectId: ids.project,
      detectorId: DETECTOR,
      title: name,
      criteriaCovers: "covers",
      criteriaExcludes: "excludes",
      anchorText: "anchor",
      firstSeenAt: new Date(NOW.getTime() - Math.max(...ages) * DAY),
      lastSeenAt: new Date(NOW.getTime() - Math.min(...ages) * DAY),
      hitCount: ages.length,
      notifiedHitCount: ages.length,
      reopenSeq: 0,
      notifiedReopenSeq: 0,
    },
  });
  for (const age of ages) {
    const seenAt = new Date(NOW.getTime() - age * DAY);
    await prisma.signalHit.create({ data: hit(id, seenAt, seenAt) });
  }
  return id;
}

function hit(signalId: string, seenAt: Date, reportedAt: Date | null) {
  hitCount += 1;
  return {
    runId: `run_${hitCount}_${suffix}`,
    signalId,
    projectId: ids.project,
    detectorId: DETECTOR,
    traceId: `trace_${hitCount}`,
    findingId: `finding_${hitCount}`,
    seenAt,
    reportedAt,
  };
}

/** A new hit, written the way the signal writer does: the row and the count together. */
async function addHit(signalId: string): Promise<void> {
  await prisma.$transaction([
    prisma.signalHit.create({ data: hit(signalId, NOW, null) }),
    prisma.signal.update({ where: { id: signalId }, data: { hitCount: { increment: 1 } } }),
  ]);
}

/** What trace_ttl_days deletes from signal_hits for a 30-day setting. */
async function expireHitsOlderThan30Days(signalId: string): Promise<void> {
  await prisma.signalHit.deleteMany({
    where: { signalId, seenAt: { lt: new Date(NOW.getTime() - 30 * DAY) } },
  });
}

/** The project's signals the digest still has to record. */
async function pending(): Promise<string[]> {
  const { signals } = await loadDigestInput(prisma, ids.project);
  return signals.map((s) => s.id);
}

async function recordProjectDigest(): Promise<void> {
  const input = await loadDigestInput(prisma, ids.project);
  await recordDigest(prisma, planSignalDigest(input), NOW);
}

async function counts(signalId: string) {
  return prisma.signal.findUniqueOrThrow({
    where: { id: signalId },
    select: { hitCount: true, notifiedHitCount: true },
  });
}

describe.skipIf(!url)("signal digest counts on Postgres", () => {
  beforeAll(async () => {
    await prisma.workspace.create({ data: { id: ids.workspace, name: `digest ${suffix}` } });
    await prisma.project.create({
      data: { id: ids.project, workspaceId: ids.workspace, name: `digest ${suffix}` },
    });
  });

  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: ids.workspace } });
    await prisma.$disconnect();
  });

  it("settles a signal whose reported hits were deleted once its next hit is reported", async () => {
    const signal = await signalWithReportedHits("expired", [10, 45, 120]);
    await expireHitsOlderThan30Days(signal);
    await addHit(signal);
    expect(await pending()).toContain(signal);

    await recordProjectDigest();

    expect(await counts(signal)).toEqual({ hitCount: 4, notifiedHitCount: 4 });
    expect(await pending()).not.toContain(signal);
  });

  it("counts the reported hits as before while every hit is still stored", async () => {
    const signal = await signalWithReportedHits("stored", [5, 6]);
    await addHit(signal);

    await recordProjectDigest();

    const reported = await prisma.signalHit.count({
      where: { signalId: signal, reportedAt: { not: null } },
    });
    expect(reported).toBe(3);
    expect(await counts(signal)).toEqual({ hitCount: 3, notifiedHitCount: 3 });
    expect(await pending()).not.toContain(signal);
  });
});
