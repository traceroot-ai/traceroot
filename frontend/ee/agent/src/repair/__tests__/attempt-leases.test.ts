import { beforeEach, describe, expect, it, vi } from "vitest";

const interrupt = vi.fn();
vi.mock("@traceroot/core/repair-attempts", async (original) => ({
  ...(await original<typeof import("@traceroot/core/repair-attempts")>()),
  interruptExpiredRepairAttempt: (...args: unknown[]) => interrupt(...args),
}));

const { attemptLeaseView } = await import("../attempt-leases.js");

const NOW = new Date("2026-12-10T12:00:00Z");
const later = new Date(NOW.getTime() + 60_000);
const earlier = new Date(NOW.getTime() - 60_000);

type Row = { id: string; state: string; leaseOwner: string | null; leaseExpiresAt: Date | null };

function store(rows: Row[]) {
  return {
    repairAttempt: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        rows.filter((r) => where.id.in.includes(r.id)),
      ),
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) => rows.find((r) => r.id === where.id) ?? null,
      ),
    },
  };
}

beforeEach(() => interrupt.mockReset());

describe("attempt lease view", () => {
  it("counts only a live lease in a leased state as live", async () => {
    const db = store([
      {
        id: "reproducing-live",
        state: "reproducing",
        leaseOwner: "agent-1",
        leaseExpiresAt: later,
      },
      {
        id: "verifying-expired",
        state: "verifying",
        leaseOwner: "agent-1",
        leaseExpiresAt: earlier,
      },
      { id: "publishing-live", state: "publishing", leaseOwner: "agent-2", leaseExpiresAt: later },
      { id: "reproduced", state: "reproduced", leaseOwner: null, leaseExpiresAt: null },
      { id: "no-owner", state: "reproducing", leaseOwner: null, leaseExpiresAt: later },
    ]);
    const view = attemptLeaseView(db as never, () => NOW);
    const live = await view.liveAttempts([
      "reproducing-live",
      "verifying-expired",
      "publishing-live",
      "reproduced",
      "no-owner",
      "deleted",
    ]);
    expect([...live].sort()).toEqual(["publishing-live", "reproducing-live"]);
    expect(await view.liveAttempts([])).toEqual(new Set());
  });

  it("interrupts an expired running attempt before its sandboxes go", async () => {
    interrupt.mockResolvedValue({ ok: true, attempt: { id: "a", state: "interrupted" } });
    const view = attemptLeaseView(store([]) as never, () => NOW);
    expect(await view.release("a")).toBe(true);
    expect(interrupt).toHaveBeenCalledWith(expect.anything(), { attemptId: "a", now: NOW });
  });

  it.each([
    ["the lease was taken again", "lease_held", false],
    ["the attempt changed meanwhile", "stale", false],
    ["the attempt no longer exists", "not_found", true],
  ])("when %s, release returns %s", async (_label, reason, expected) => {
    interrupt.mockResolvedValue({ ok: false, reason });
    expect(await attemptLeaseView(store([]) as never, () => NOW).release("a")).toBe(expected);
  });

  it("lets a finished attempt's sandbox go but keeps a live publishing one's", async () => {
    interrupt.mockResolvedValue({ ok: false, reason: "invalid_transition" });
    const db = store([
      { id: "done", state: "verified", leaseOwner: null, leaseExpiresAt: null },
      { id: "pub-live", state: "publishing", leaseOwner: "agent-1", leaseExpiresAt: later },
      { id: "pub-expired", state: "publishing", leaseOwner: "agent-1", leaseExpiresAt: earlier },
    ]);
    const view = attemptLeaseView(db as never, () => NOW);
    expect(await view.release("done")).toBe(true);
    expect(await view.release("pub-live")).toBe(false);
    expect(await view.release("pub-expired")).toBe(true);
  });
});
