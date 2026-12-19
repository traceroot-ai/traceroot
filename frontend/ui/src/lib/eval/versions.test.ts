/**
 * publishDatasetVersion's pointer-swap concurrency.
 *
 * The dataset row has no row lock during the surrounding transaction, so two
 * publishes that both read `currentVersionId = V1` must not both succeed in
 * moving the pointer — the loser has to see its base has moved, not silently
 * overwrite the winner. This drives the real function against a tiny in-memory
 * fake prisma that lets a test control the read/write interleaving directly,
 * rather than relying on real transaction timing.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { versionSnowflakeFromMs } from "./snowflake";

type FakeDataset = { id: string; projectId: string; currentVersionId: string | null };
type FakeVersion = {
  id: string;
  datasetId: string;
  versionNumber: number;
  idempotencyKey?: string | null;
  createTime?: Date;
};
type FakeTestCase = { id: string; datasetVersionId: string; testCaseId: string; createTime: Date };

function makeFakeDb() {
  const dataset: FakeDataset = { id: "ds1", projectId: "p1", currentVersionId: "v0" };
  const versions: FakeVersion[] = [{ id: "v0", datasetId: "ds1", versionNumber: 1 }];
  const testCases: FakeTestCase[] = [];

  // Lets a test pause a specific call's `dataset.findFirst` mid-flight, to force
  // a stale-read race deterministically instead of hoping for real timing.
  let findFirstGate: Promise<void> | null = null;
  const beforeInsert = vi.fn<(version: FakeVersion) => Promise<void>>();

  const tx = {
    dataset: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; projectId?: string } }) => {
        if (where.id !== dataset.id) return null;
        const snapshot = { id: dataset.id, currentVersionId: dataset.currentVersionId };
        if (findFirstGate) {
          const gate = findFirstGate;
          findFirstGate = null; // only the next call after arming waits
          await gate;
        }
        return snapshot;
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string; projectId: string; currentVersionId: string | null };
          data: { currentVersionId: string };
        }) => {
          if (
            where.id === dataset.id &&
            where.projectId === dataset.projectId &&
            where.currentVersionId === dataset.currentVersionId
          ) {
            dataset.currentVersionId = data.currentVersionId;
            return { count: 1 };
          }
          return { count: 0 };
        },
      ),
    },
    datasetVersion: {
      findFirst: vi.fn(
        async ({ where, orderBy }: { where: Record<string, unknown>; orderBy?: unknown }) => {
          const scoped = versions.filter((v) => v.datasetId === where.datasetId);
          if ("idempotencyKey" in where) {
            return scoped.find((v) => v.idempotencyKey === where.idempotencyKey) ?? null;
          }
          if ("versionNumber" in where) {
            return scoped.find((v) => v.versionNumber === where.versionNumber) ?? null;
          }
          if (orderBy) {
            const sorted = scoped.sort((a, b) => b.versionNumber - a.versionNumber);
            return sorted[0] ?? null;
          }
          return null;
        },
      ),
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          versions.find((v) => v.id === where.id) ?? null,
      ),
      createMany: vi.fn(
        async ({
          data: [version],
          skipDuplicates,
        }: {
          data: FakeVersion[];
          skipDuplicates?: boolean;
        }) => {
          await beforeInsert(version);
          if (
            versions.some(
              (v) =>
                v.id === version.id ||
                (v.datasetId === version.datasetId && v.versionNumber === version.versionNumber),
            )
          ) {
            if (skipDuplicates) return { count: 0 };
            throw Object.assign(new Error("Duplicate version"), { code: "P2002" });
          }
          versions.push(version);
          return { count: 1 };
        },
      ),
    },
    testCase: {
      findMany: vi.fn(async ({ where }: { where: { datasetVersionId: string } }) =>
        testCases.filter((c) => c.datasetVersionId === where.datasetVersionId),
      ),
      count: vi.fn(
        async ({ where }: { where: { datasetVersionId: string } }) =>
          testCases.filter((c) => c.datasetVersionId === where.datasetVersionId).length,
      ),
      createMany: vi.fn(async ({ data }: { data: FakeTestCase[] }) => {
        testCases.push(...data);
      }),
    },
  };

  const prisma = { $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx)) };

  return {
    prisma,
    dataset,
    versions,
    beforeInsert,
    armFindFirstGate: (gate: Promise<void>) => {
      findFirstGate = gate;
    },
  };
}

const fakeDb = vi.hoisted(() => ({ current: null as ReturnType<typeof makeFakeDb> | null }));

vi.mock("@traceroot/core", () => ({
  get prisma() {
    return fakeDb.current!.prisma;
  },
}));

import { publishDatasetVersion, VersionConflict, contentSignature } from "./versions";
import type { TestCaseSeed } from "./versions";

beforeEach(() => {
  fakeDb.current = makeFakeDb();
});

describe("publishDatasetVersion — pointer compare-and-swap", () => {
  it("publishes normally when nothing else touched the dataset", async () => {
    const result = await publishDatasetVersion({
      datasetId: "ds1",
      projectId: "p1",
      transform: (current) => ({ cases: current, focusTestCaseId: "" }),
    });
    expect(result.versionNumber).toBe(2);
    expect(fakeDb.current!.dataset.currentVersionId).toBe(result.versionId);
  });

  it("retries a snowflake taken by another dataset after allocation", async () => {
    const db = fakeDb.current!;
    db.beforeInsert.mockImplementationOnce(async (version) => {
      db.versions.push({ ...version, datasetId: "other" });
    });
    const published = await publishDatasetVersion({
      datasetId: "ds1",
      projectId: "p1",
      transform: (cases) => ({ cases, focusTestCaseId: "" }),
    });
    const nextMs = db.versions[1].createTime!.getTime() + 1;
    expect(published.versionId).toBe(versionSnowflakeFromMs(nextMs, 2));
    expect(db.versions[2].createTime).toEqual(new Date(nextMs));
    expect(db.dataset.currentVersionId).toBe(published.versionId);
  });

  it.each([true, false])("handles a concurrent version insert (same key: %s)", async (sameKey) => {
    const db = fakeDb.current!;
    const publish = (idempotencyKey: string) =>
      publishDatasetVersion({
        datasetId: "ds1",
        projectId: "p1",
        idempotencyKey,
        transform: (cases) => ({ cases, focusTestCaseId: "" }),
      });

    let winner!: Awaited<ReturnType<typeof publish>>;
    db.beforeInsert.mockImplementationOnce(async () => {
      winner = await publish("winner");
    });
    const pending = publish(sameKey ? "winner" : "other");
    if (sameKey) {
      const replay = await pending;
      expect(replay).toEqual({ ...winner, replayed: true });
    } else {
      const error = await pending.catch((err: unknown) => err);
      expect(error).toBeInstanceOf(VersionConflict);
      expect(error).toMatchObject({ currentVersionId: winner.versionId });
    }
    expect(db.versions).toHaveLength(2);
    expect(db.dataset.currentVersionId).toBe(winner.versionId);
  });

  it("rejects a publish whose base moved between its read and its write, instead of silently overwriting", async () => {
    // B reads `currentVersionId = v0` first, then pauses (simulating another
    // request winning the race in between); A then publishes fully on top of
    // that same v0 and moves the pointer. When B resumes, its write must see
    // that its base is stale rather than clobbering A's published version.
    let releaseB!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    fakeDb.current!.armFindFirstGate(gate);

    const bPromise = publishDatasetVersion({
      datasetId: "ds1",
      projectId: "p1",
      transform: (current) => ({ cases: current, focusTestCaseId: "" }),
    });

    const aResult = await publishDatasetVersion({
      datasetId: "ds1",
      projectId: "p1",
      transform: (current) => ({ cases: current, focusTestCaseId: "" }),
    });
    expect(aResult.versionNumber).toBe(2);
    expect(fakeDb.current!.dataset.currentVersionId).toBe(aResult.versionId);

    releaseB();
    await expect(bPromise).rejects.toBeInstanceOf(VersionConflict);

    // A's publish is still the live version — the pointer never moved to B's,
    // which is the invariant the compare-and-swap exists to protect. (The real
    // transaction also rolls back B's created version row; this fake isn't
    // transactional, so that part isn't re-asserted here.)
    expect(fakeDb.current!.dataset.currentVersionId).toBe(aResult.versionId);
  });
});

describe("contentSignature — canonicalizes DECODED input/expected", () => {
  const seed = (over: Partial<TestCaseSeed>): TestCaseSeed => ({
    testCaseId: "tc1",
    input: '"x"',
    expected: null,
    metadata: null,
    review: "needs_review",
    captureReason: "manual",
    sourceTraceId: null,
    sourceSpanId: null,
    sourceSpanName: null,
    sourceSpanKind: null,
    addedBy: null,
    ...over,
  });

  it("treats reordered object keys in the encoded input as the same content", () => {
    expect(contentSignature([seed({ input: '{"a":1,"b":2}' })])).toBe(
      contentSignature([seed({ input: '{"b":2,"a":1}' })]),
    );
  });

  it("still distinguishes genuinely different content", () => {
    expect(contentSignature([seed({ input: '{"a":1}' })])).not.toBe(
      contentSignature([seed({ input: '{"a":2}' })]),
    );
  });

  it('does not conflate the string "42" with the number 42', () => {
    expect(contentSignature([seed({ input: '"42"' })])).not.toBe(
      contentSignature([seed({ input: "42" })]),
    );
  });

  it("does NOT throw on a pre-existing row whose stored content holds a lone surrogate", () => {
    // A row stored (before the guards, or via another path) with an unpaired UTF-16
    // surrogate must keep a stable signature — an unrelated publish that never touches
    // it must not blow up because every row is re-canonicalized on every publish.
    const bad = seed({ testCaseId: "tcbad", input: "\uD800", expected: "\uDC00" });
    expect(() => contentSignature([bad])).not.toThrow();
    // Stable: the same stored bad content signs identically on both sides of the
    // content-addressed upsert comparison, so unchanged content still short-circuits.
    expect(contentSignature([bad])).toBe(contentSignature([bad]));
  });

  it("a lone surrogate in one row does not poison a sibling row's signature", () => {
    const good = seed({ testCaseId: "tcgood", input: '{"a":1}' });
    const bad = seed({ testCaseId: "tcbad", input: "\uD800" });
    expect(() => contentSignature([good, bad])).not.toThrow();
    // Editing only the bad row still changes the signature; the good row's own entry is
    // untouched (sibling corruption must not silently alter a neighbour's signature).
    const before = JSON.parse(contentSignature([good, bad])) as Array<{ id: string }>;
    const after = JSON.parse(
      contentSignature([good, seed({ testCaseId: "tcbad", input: "\uDBFF" })]),
    ) as Array<{ id: string }>;
    expect(after.find((row) => row.id === "tcgood")).toEqual(
      before.find((row) => row.id === "tcgood"),
    );
    expect(after.find((row) => row.id === "tcbad")).not.toEqual(
      before.find((row) => row.id === "tcbad"),
    );
  });
});
