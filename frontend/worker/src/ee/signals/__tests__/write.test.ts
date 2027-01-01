import { describe, expect, it } from "vitest";
import { RCA_COOLDOWN_MS } from "../config.js";
import { applyAssignment, type Placement, type WaitingHit } from "../write.js";

type SignalRow = {
  id: string;
  projectId: string;
  detectorId: string;
  status: string;
  resolvedAt: Date | null;
  reopenSeq: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  mergedIntoId: string | null;
  groupKey: string | null;
  hitCount: number;
  criteriaVersion: number;
};

const ASSIGNED_AT = new Date("2026-09-30T10:00:05Z");

/** In-memory stand-in for the tables the write touches, logging statement order. */
function fakeDb(
  signals: SignalRow[],
  hits: {
    runId: string;
    signalId: string;
    score?: number | null;
    criteriaVersion?: number | null;
    traceStartTime?: Date | null;
    gitRef?: string | null;
  }[] = [],
  rcas: { signalId: string; createTime: Date; failed?: boolean }[] = [],
) {
  const log: string[] = [];
  const rcaRows: Record<string, unknown>[] = [];
  const rcaUpserts: Record<string, unknown>[] = [];
  const events: Record<string, unknown>[] = [];
  const created: Record<string, unknown>[] = [];
  const hitRows: Record<string, unknown>[] = [];
  const pick = (row: SignalRow | undefined) => row ?? null;
  const tx = {
    $executeRaw: async (_s: TemplateStringsArray, ...v: unknown[]) => {
      log.push(`lock:${v.join("/")}`);
      return 1;
    },
    signalHit: {
      findUnique: async ({ where }: { where: { runId: string } }) => {
        log.push("hit?");
        const h = hits.find((x) => x.runId === where.runId);
        if (!h) return null;
        const s = signals.find((x) => x.id === h.signalId)!;
        return {
          score: h.score ?? null,
          traceStartTime: h.traceStartTime === undefined ? t("08:00:00") : h.traceStartTime,
          gitRef: h.gitRef ?? null,
          criteriaVersion: h.criteriaVersion ?? null,
          assignedAt: ASSIGNED_AT,
          signal: { id: s.id, reopenSeq: s.reopenSeq },
        };
      },
      update: async ({
        where,
        data,
      }: {
        where: { runId: string };
        data: { traceStartTime?: Date; gitRef?: string };
      }) => {
        log.push(
          Object.keys(data)
            .map((k) => (k === "gitRef" ? "hit-ref" : "hit-time"))
            .join("+"),
        );
        const h = hits.find((x) => x.runId === where.runId)!;
        Object.assign(h, data);
        return h;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        log.push("hit+");
        hitRows.push(data);
        return { assignedAt: ASSIGNED_AT };
      },
    },
    signal: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        pick(signals.find((s) => s.id === where.id)),
      findFirst: async ({
        where,
      }: {
        where: { projectId: string; groupKey: string; detectorId: string };
      }) =>
        pick(
          signals.find(
            (s) =>
              s.projectId === where.projectId &&
              s.groupKey === where.groupKey &&
              s.detectorId === where.detectorId,
          ),
        ),
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        log.push(`update:${where.id}`);
        const s = signals.find((x) => x.id === where.id)!;
        if ("reopenSeq" in data) {
          s.status = "open";
          s.resolvedAt = null;
          s.reopenSeq += 1;
          return { reopenSeq: s.reopenSeq };
        }
        s.hitCount += 1;
        s.firstSeenAt = data.firstSeenAt as Date;
        s.lastSeenAt = data.lastSeenAt as Date;
        return s;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        log.push("create");
        created.push(data);
        return { id: "new-sig", criteriaVersion: 1 };
      },
    },
    signalRca: {
      findFirst: async ({ where }: { where: { signalId: string; OR?: unknown[] } }) => {
        // The cooldown reads only analyses that succeeded or are still in flight.
        expect(where.OR).toEqual([
          { result: { not: null } },
          { rca: { status: { in: ["pending", "running"] } } },
        ]);
        const mine = rcas.filter((r) => r.signalId === where.signalId && !r.failed);
        mine.sort((a, b) => b.createTime.getTime() - a.createTime.getTime());
        return mine[0] ?? null;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        log.push("rca+");
        rcaRows.push(data);
      },
    },
    detectorRca: {
      upsert: async (args: Record<string, unknown>) => {
        log.push("rca-seed");
        rcaUpserts.push(args);
      },
    },
    signalStatusEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        log.push("event");
        events.push(data);
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { signalId: string; runId: string; gitRef: null };
        data: { gitRef: string };
      }) => {
        log.push("event-ref");
        const mine = events.filter(
          (e) => e.signalId === where.signalId && e.runId === where.runId && e.gitRef === null,
        );
        for (const e of mine) Object.assign(e, data);
        return { count: mine.length };
      },
    },
  };
  const db = { $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) };
  return { db: db as never, log, events, created, hitRows, rcaRows, rcaUpserts };
}

const t = (iso: string) => new Date(`2026-09-30T${iso}Z`);
const signal = (over: Partial<SignalRow>): SignalRow => ({
  id: "sigA",
  projectId: "p",
  detectorId: "d",
  status: "open",
  resolvedAt: null,
  reopenSeq: 0,
  firstSeenAt: t("09:00:00"),
  lastSeenAt: t("09:00:00"),
  mergedIntoId: null,
  groupKey: null,
  hitCount: 4,
  criteriaVersion: 2,
  ...over,
});
const hit = (over: Partial<WaitingHit> = {}): WaitingHit => ({
  runId: "run1",
  projectId: "p",
  detectorId: "d",
  traceId: "trace1",
  findingId: "f1",
  seenAt: t("10:00:00"),
  traceStartTime: t("09:59:00"),
  gitRef: null,
  summary: "s",
  data: {},
  groupKey: null,
  ...over,
});
const NO_RCA = { rca: false };
const attach = (signalId = "sigA", score: number | null = 0.95): Placement => ({
  kind: "attach",
  signalId,
  score,
  criteriaVersion: 2,
});

describe("applyAssignment", () => {
  it("attaches under the partition lock and records the hit with its score and criteria version", async () => {
    const f = fakeDb([signal({})]);
    const r = await applyAssignment(f.db, hit(), attach(), NO_RCA);
    expect(r).toEqual({
      outcome: "attached",
      signalId: "sigA",
      reopenSeq: 0,
      score: 0.95,
      criteriaVersion: 2,
      assignedAt: ASSIGNED_AT,
      rcaFindingId: null,
    });
    expect(f.log).toEqual(["lock:p/d", "hit?", "update:sigA", "hit+"]);
    expect(f.hitRows[0]).toMatchObject({
      runId: "run1",
      signalId: "sigA",
      score: 0.95,
      criteriaVersion: 2,
      findingId: "f1",
      traceId: "trace1",
    });
  });

  it("widens first and last seen", async () => {
    const rows = [signal({})];
    const f = fakeDb(rows);
    await applyAssignment(f.db, hit({ seenAt: t("08:00:00") }), attach(), NO_RCA);
    expect(rows[0].firstSeenAt).toEqual(t("08:00:00"));
    expect(rows[0].lastSeenAt).toEqual(t("09:00:00"));
    expect(rows[0].hitCount).toBe(5);
  });

  it("returns the stored assignment unchanged when the hit is already recorded", async () => {
    const f = fakeDb(
      [signal({ reopenSeq: 2 })],
      [{ runId: "run1", signalId: "sigA", score: 0.7, criteriaVersion: 1 }],
    );
    const r = await applyAssignment(f.db, hit(), attach("", null), NO_RCA);
    expect(r).toEqual({
      outcome: "duplicate",
      signalId: "sigA",
      reopenSeq: 2,
      score: 0.7,
      criteriaVersion: 1,
      assignedAt: ASSIGNED_AT,
      rcaFindingId: null,
    });
    expect(f.log).toEqual(["lock:p/d", "hit?"]);
  });

  it("fills a missing trace time on retry without changing placement or lifecycle", async () => {
    const stored = [{ runId: "run1", signalId: "sigA", traceStartTime: null as Date | null }];
    const rows = [signal({ hitCount: 4, reopenSeq: 2 })];
    const f = fakeDb(rows, stored);
    const r = await applyAssignment(f.db, hit(), attach(), NO_RCA);
    expect(stored[0].traceStartTime).toEqual(hit().traceStartTime);
    expect(r.outcome).toBe("duplicate");
    expect(r.assignedAt).toBe(ASSIGNED_AT);
    expect(rows[0]).toMatchObject({ hitCount: 4, reopenSeq: 2 });
    expect(f.log).toEqual(["lock:p/d", "hit?", "hit-time"]);
    await applyAssignment(f.db, hit(), attach(), NO_RCA);
    expect(f.log.filter((x) => x === "hit-time")).toHaveLength(1);
  });

  it("keeps an unknown trace time null instead of substituting detection time", async () => {
    const f = fakeDb([signal({})]);
    await applyAssignment(f.db, hit({ traceStartTime: null }), attach(), NO_RCA);
    expect(f.hitRows[0]).toMatchObject({ traceStartTime: null, seenAt: hit().seenAt });
  });

  it("follows a merge made after the decision and drops the criteria version", async () => {
    const f = fakeDb([signal({ id: "sigA", mergedIntoId: "sigB" }), signal({ id: "sigB" })]);
    const r = await applyAssignment(f.db, hit(), attach("sigA"), NO_RCA);
    expect(r.signalId).toBe("sigB");
    expect(r.criteriaVersion).toBe(null);
    // The score was judged against the merged-away signal, so it is not kept.
    expect(r.score).toBe(null);
    expect(f.hitRows[0]).toMatchObject({ signalId: "sigB", criteriaVersion: null, score: null });
  });

  it("refuses a merge cycle and a vanished target", async () => {
    const cycle = fakeDb([
      signal({ id: "sigA", mergedIntoId: "sigB" }),
      signal({ id: "sigB", mergedIntoId: "sigA" }),
    ]);
    await expect(applyAssignment(cycle.db, hit(), attach("sigA"), NO_RCA)).rejects.toThrow(
      "merge chain",
    );
    const gone = fakeDb([]);
    await expect(applyAssignment(gone.db, hit(), attach("sigA"), NO_RCA)).rejects.toThrow(
      "vanished",
    );
  });

  it("reopens a resolved signal for a trace that started after the resolve", async () => {
    const rows = [signal({ status: "resolved", resolvedAt: t("09:30:00"), reopenSeq: 1 })];
    const f = fakeDb(rows);
    const r = await applyAssignment(f.db, hit({ traceStartTime: t("09:45:00") }), attach(), NO_RCA);
    expect(r).toMatchObject({ outcome: "reopened", signalId: "sigA", reopenSeq: 2 });
    expect(f.events[0]).toMatchObject({
      actorUserId: "system",
      fromStatus: "resolved",
      toStatus: "open",
      reason: "new_hit",
    });
    expect(rows[0].status).toBe("open");
  });

  it("counts a late hit from a trace that started before the resolve without reopening", async () => {
    const rows = [signal({ status: "resolved", resolvedAt: t("09:30:00") })];
    const f = fakeDb(rows);
    const r = await applyAssignment(f.db, hit({ traceStartTime: t("09:20:00") }), attach(), NO_RCA);
    expect(r.outcome).toBe("attached");
    expect(f.events).toEqual([]);
    expect(rows[0].status).toBe("resolved");
  });

  describe("code versions", () => {
    const resolved = { status: "resolved", resolvedAt: t("09:30:00") };

    it("records the trace's git ref on the hit", async () => {
      const f = fakeDb([signal({})]);
      await applyAssignment(f.db, hit({ gitRef: "a1b2c3d" }), attach(), NO_RCA);
      expect(f.hitRows[0]).toMatchObject({ gitRef: "a1b2c3d" });
    });

    it("names the version of the hit that reopened the signal", async () => {
      const f = fakeDb([signal({ ...resolved, reopenSeq: 1 })]);
      const regressed = hit({ traceStartTime: t("09:45:00"), gitRef: "f9e8d7c" });
      const r = await applyAssignment(f.db, regressed, attach(), NO_RCA);
      expect(r).toMatchObject({ outcome: "reopened", reopenSeq: 2 });
      expect(f.events).toEqual([expect.objectContaining({ reason: "new_hit", gitRef: "f9e8d7c" })]);
    });

    it("reopens by today's rule whatever the version, even one that hit before the resolve", async () => {
      const rows = [signal({})];
      const f = fakeDb(rows);
      // The build hits while the signal is open...
      const before = hit({ runId: "run-before", traceStartTime: t("09:10:00"), gitRef: "a1b2c3d" });
      expect((await applyAssignment(f.db, before, attach(), NO_RCA)).outcome).toBe("attached");
      // ...a person resolves it, and a later trace from the same build reopens it.
      Object.assign(rows[0], resolved);
      const after = hit({ runId: "run-after", traceStartTime: t("09:45:00"), gitRef: "a1b2c3d" });
      expect((await applyAssignment(f.db, after, attach(), NO_RCA)).outcome).toBe("reopened");
      expect(f.events).toEqual([
        expect.objectContaining({ reason: "new_hit", gitRef: "a1b2c3d", runId: "run-after" }),
      ]);
    });

    it("records no version for a reopen from a trace without one", async () => {
      const f = fakeDb([signal(resolved)]);
      await applyAssignment(f.db, hit({ traceStartTime: t("09:45:00") }), attach(), NO_RCA);
      expect(f.events[0]).toMatchObject({ reason: "new_hit", gitRef: null });
    });

    it("fills a missing git ref on retry, once", async () => {
      const stored = [{ runId: "run1", signalId: "sigA", gitRef: null as string | null }];
      const f = fakeDb([signal({})], stored);
      await applyAssignment(f.db, hit({ gitRef: "a1b2c3d" }), attach(), NO_RCA);
      expect(stored[0].gitRef).toBe("a1b2c3d");
      expect(f.log).toEqual(["lock:p/d", "hit?", "hit-ref", "event-ref"]);
      await applyAssignment(f.db, hit({ gitRef: "a1b2c3d" }), attach(), NO_RCA);
      expect(f.log.filter((x) => x === "hit-ref")).toHaveLength(1);
    });

    it("names the version on a reopen the hit caused before its trace row was visible", async () => {
      const stored: { runId: string; signalId: string; gitRef: string | null }[] = [];
      const f = fakeDb([signal(resolved)], stored);
      // First attempt: no trace row yet, so no start and no ref; it reopens by detection time.
      const r = await applyAssignment(
        f.db,
        hit({ seenAt: t("09:45:00"), traceStartTime: null }),
        attach(),
        NO_RCA,
      );
      expect(r.outcome).toBe("reopened");
      expect(f.events).toEqual([expect.objectContaining({ runId: "run1", gitRef: null })]);
      stored.push({ runId: "run1", signalId: "sigA", gitRef: null });
      // The retry brings the trace row: the hit and the reopen it caused name the version.
      await applyAssignment(f.db, hit({ gitRef: "f9e8d7c" }), attach(), NO_RCA);
      expect(stored[0].gitRef).toBe("f9e8d7c");
      expect(f.events).toEqual([expect.objectContaining({ runId: "run1", gitRef: "f9e8d7c" })]);
    });
  });

  it("counts hits on a dismissed signal silently", async () => {
    const rows = [signal({ status: "dismissed" })];
    const f = fakeDb(rows);
    const r = await applyAssignment(f.db, hit({ traceStartTime: t("11:00:00") }), attach(), NO_RCA);
    expect(r.outcome).toBe("attached");
    expect(rows[0].status).toBe("dismissed");
    expect(rows[0].hitCount).toBe(5);
  });

  it("creates a signal with this hit as its anchor, keeping its criteria check result", async () => {
    const f = fakeDb([]);
    const r = await applyAssignment(
      f.db,
      hit(),
      {
        kind: "create",
        signal: { title: "T", covers: "C", excludes: "E" },
        anchorText: "material",
        anchorEmbedding: [0.1, 0.2],
        validated: false,
      },
      NO_RCA,
    );
    expect(r).toMatchObject({
      outcome: "created",
      signalId: "new-sig",
      reopenSeq: 0,
      criteriaVersion: 1,
      score: null,
    });
    expect(f.created[0]).toMatchObject({
      title: "T",
      criteriaCovers: "C",
      criteriaExcludes: "E",
      anchorText: "material",
      anchorEmbedding: [0.1, 0.2],
      groupKey: null,
      criteriaValidated: false,
      hitCount: 1,
      firstSeenAt: t("10:00:00"),
    });
    expect(f.hitRows[0]).toMatchObject({ signalId: "new-sig", criteriaVersion: 1, score: null });
  });

  it("groups a Jev-path hit into its category's signal, creating it once", async () => {
    const group: Placement = {
      kind: "group",
      groupKey: "fabrication",
      signal: { title: "Fabrication", covers: "c", excludes: "" },
      anchorText: "m",
    };
    const fresh = fakeDb([]);
    expect((await applyAssignment(fresh.db, hit(), group, NO_RCA)).outcome).toBe("created");
    // A category signal's criteria are fixed text: no check ran.
    expect(fresh.created[0]).toMatchObject({
      groupKey: "fabrication",
      anchorEmbedding: [],
      criteriaValidated: null,
    });
    // Category signals are never judged against criteria, so no version is recorded.
    expect(fresh.hitRows[0]).toMatchObject({ criteriaVersion: null });

    const existing = fakeDb([
      signal({ id: "other-project", projectId: "q", groupKey: "fabrication" }),
      signal({ id: "sigG", groupKey: "fabrication" }),
    ]);
    const r = await applyAssignment(existing.db, hit(), group, NO_RCA);
    expect(r).toMatchObject({ outcome: "attached", signalId: "sigG" });
  });

  describe("RCA", () => {
    const create: Placement = {
      kind: "create",
      signal: { title: "T", covers: "C", excludes: "E" },
      anchorText: "m",
      anchorEmbedding: [1],
      validated: true,
    };
    const NOW = t("12:00:00").getTime();

    it("opens an RCA for the hit that creates a signal, in the same transaction", async () => {
      const f = fakeDb([]);
      const r = await applyAssignment(f.db, hit(), create, { rca: true, now: NOW });
      expect(r.rcaFindingId).toBe("f1");
      expect(f.rcaRows).toEqual([{ signalId: "new-sig", reopenSeq: 0, findingId: "f1" }]);
      // Seeded pending; an existing row of an earlier run goes back to pending.
      expect(f.rcaUpserts[0]).toMatchObject({
        where: { findingId: "f1" },
        create: { findingId: "f1", projectId: "p", status: "pending" },
        update: { projectId: "p", status: "pending" },
      });
      expect(f.log.indexOf("rca-seed")).toBeLessThan(f.log.indexOf("rca+"));
    });

    it("opens an RCA for a reopening once the last RCA is a day old", async () => {
      const rows = [signal({ status: "resolved", resolvedAt: t("09:30:00"), reopenSeq: 1 })];
      const f = fakeDb(
        rows,
        [],
        [{ signalId: "sigA", createTime: new Date(NOW - 25 * 3_600_000) }],
      );
      const r = await applyAssignment(f.db, hit({ traceStartTime: t("09:45:00") }), attach(), {
        rca: true,
        now: NOW,
      });
      expect(r).toMatchObject({ outcome: "reopened", rcaFindingId: "f1" });
      expect(f.rcaRows).toEqual([{ signalId: "sigA", reopenSeq: 2, findingId: "f1" }]);
    });

    it("opens an RCA for a reopening exactly a day after the last one", async () => {
      const rows = [signal({ status: "resolved", resolvedAt: t("09:30:00") })];
      const f = fakeDb(
        rows,
        [],
        [{ signalId: "sigA", createTime: new Date(NOW - RCA_COOLDOWN_MS) }],
      );
      const r = await applyAssignment(f.db, hit({ traceStartTime: t("09:45:00") }), attach(), {
        rca: true,
        now: NOW,
      });
      expect(r).toMatchObject({ outcome: "reopened", rcaFindingId: "f1" });
    });

    it("skips the RCA of a reopening within a day of the last one", async () => {
      const rows = [signal({ status: "resolved", resolvedAt: t("09:30:00") })];
      const f = fakeDb(rows, [], [{ signalId: "sigA", createTime: new Date(NOW - 3_600_000) }]);
      const r = await applyAssignment(f.db, hit({ traceStartTime: t("09:45:00") }), attach(), {
        rca: true,
        now: NOW,
      });
      expect(r).toMatchObject({ outcome: "reopened", rcaFindingId: null });
      expect(f.rcaRows).toEqual([]);
    });

    it("opens an RCA for a reopening within a day of an analysis that failed", async () => {
      const rows = [signal({ status: "resolved", resolvedAt: t("09:30:00") })];
      const f = fakeDb(
        rows,
        [],
        [
          { signalId: "sigA", createTime: new Date(NOW - 30 * 3_600_000) },
          { signalId: "sigA", createTime: new Date(NOW - 3_600_000), failed: true },
        ],
      );
      const r = await applyAssignment(f.db, hit({ traceStartTime: t("09:45:00") }), attach(), {
        rca: true,
        now: NOW,
      });
      expect(r).toMatchObject({ outcome: "reopened", rcaFindingId: "f1" });
    });

    it("opens none for an attach, or when the detector has RCA off", async () => {
      const f = fakeDb([signal({})]);
      const attached = await applyAssignment(f.db, hit(), attach(), { rca: true, now: NOW });
      expect(attached.rcaFindingId).toBe(null);
      const off = fakeDb([]);
      const created = await applyAssignment(off.db, hit(), create, { rca: false, now: NOW });
      expect(created.rcaFindingId).toBe(null);
      expect([...f.rcaRows, ...off.rcaRows]).toEqual([]);
    });
  });
});
