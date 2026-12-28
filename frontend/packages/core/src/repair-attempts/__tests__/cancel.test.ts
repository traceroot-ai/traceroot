/**
 * Cancel decisions without a database: a pending attempt is blocked through the
 * compare-and-set transition, a running one gets a recorded request its lease holder
 * acts on, and races with a claiming worker are re-read. The same paths against a
 * real Postgres are in repair-cancel.db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const transition = vi.hoisted(() => vi.fn());
vi.mock("../writes.ts", () => ({ transitionRepairAttempt: transition }));

import { requestRepairAttemptCancel, repairCancelRequested } from "../cancel.ts";

function fakeDb(rows: Array<Record<string, unknown> | null>, updated: number[] = []) {
  const findFirst = vi.fn();
  for (const row of rows) findFirst.mockResolvedValueOnce(row);
  const updateMany = vi.fn();
  for (const count of updated) updateMany.mockResolvedValueOnce({ count });
  return { repairAttempt: { findFirst, updateMany }, $transaction: vi.fn() } as never as {
    repairAttempt: { findFirst: typeof findFirst; updateMany: typeof updateMany };
    $transaction: ReturnType<typeof vi.fn>;
  };
}

const params = { projectId: "proj_1", attemptId: "att_1", userId: "user_1" };

beforeEach(() => transition.mockReset());

describe("cancelling a repair attempt", () => {
  it("blocks a pending attempt at once, as cancelled", async () => {
    const db = fakeDb([{ state: "pending", rowVersion: 0, cancelRequestedAt: null }]);
    transition.mockResolvedValue({ ok: true, attempt: {} });
    expect(await requestRepairAttemptCancel(db as never, params)).toEqual({
      ok: true,
      state: "blocked",
    });
    expect(transition).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ expectedRowVersion: 0, to: "blocked", reason: "cancelled" }),
    );
    expect(db.repairAttempt.updateMany).not.toHaveBeenCalled();
  });

  it("records a request for a running attempt, for its lease holder to act on", async () => {
    const db = fakeDb([{ state: "reproducing", rowVersion: 1, cancelRequestedAt: null }], [1]);
    expect(await requestRepairAttemptCancel(db as never, params)).toEqual({
      ok: true,
      state: "cancelling",
    });
    expect(transition).not.toHaveBeenCalled();
    expect(db.repairAttempt.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "att_1",
        projectId: "proj_1",
        state: "reproducing",
        cancelRequestedAt: null,
        project: { deleteTime: null },
      }),
      data: { cancelRequestedAt: expect.any(Date), cancelRequestedBy: "user_1" },
    });
  });

  it("re-reads when a worker claimed the pending attempt first", async () => {
    const db = fakeDb(
      [
        { state: "pending", rowVersion: 0, cancelRequestedAt: null },
        { state: "reproducing", rowVersion: 1, cancelRequestedAt: null },
      ],
      [1],
    );
    transition.mockResolvedValue({ ok: false, reason: "stale" });
    expect(await requestRepairAttemptCancel(db as never, params)).toEqual({
      ok: true,
      state: "cancelling",
    });
  });

  it("records a request for a verification, for its lease holder to act on", async () => {
    const db = fakeDb([{ state: "verifying", rowVersion: 4, cancelRequestedAt: null }], [1]);
    expect(await requestRepairAttemptCancel(db as never, params)).toEqual({
      ok: true,
      state: "cancelling",
    });
    expect(db.repairAttempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ state: "verifying" }) }),
    );
  });

  it("is idempotent for a running attempt already asked to stop", async () => {
    const db = fakeDb([{ state: "reproducing", rowVersion: 1, cancelRequestedAt: new Date() }]);
    expect(await requestRepairAttemptCancel(db as never, params)).toEqual({
      ok: true,
      state: "cancelling",
    });
    expect(db.repairAttempt.updateMany).not.toHaveBeenCalled();
  });

  it.each(["reproduced", "not_reproduced", "blocked", "interrupted", "expired"])(
    "has nothing to cancel in %s",
    async (state) => {
      const db = fakeDb([{ state, rowVersion: 3, cancelRequestedAt: null }]);
      expect(await requestRepairAttemptCancel(db as never, params)).toEqual({
        ok: false,
        reason: "not_cancellable",
      });
    },
  );

  it("treats another project's or a soft-deleted project's attempt as missing", async () => {
    const db = fakeDb([null]);
    expect(await requestRepairAttemptCancel(db as never, params)).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(db.repairAttempt.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "att_1", projectId: "proj_1", project: { deleteTime: null } },
      }),
    );
  });

  it("reports whether a cancel was asked for", async () => {
    expect(
      await repairCancelRequested(fakeDb([{ cancelRequestedAt: new Date() }]) as never, params),
    ).toBe(true);
    expect(
      await repairCancelRequested(fakeDb([{ cancelRequestedAt: null }]) as never, params),
    ).toBe(false);
    expect(await repairCancelRequested(fakeDb([null]) as never, params)).toBe(false);
  });
});
