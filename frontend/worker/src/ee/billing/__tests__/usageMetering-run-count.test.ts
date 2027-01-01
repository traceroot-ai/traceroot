import { describe, it, expect, vi, beforeEach } from "vitest";

// Chat runs persist as MULTIPLE assistant rows per run (one text segment per
// tool boundary); only the final segment carries usage. Billing must count
// usage-carrying rows, not raw assistant rows, or every tool boundary would
// bill as an extra run.

type PrismaQuery = { where: Record<string, unknown> };

const mocks = vi.hoisted(() => ({
  count: vi.fn(async (_query: { where: Record<string, unknown> }) => 0),
  aggregate: vi.fn(async (_query: { where: Record<string, unknown> }) => ({
    _count: { id: 0 },
    _sum: { inputTokens: 0, outputTokens: 0, cost: 0 },
  })),
  groupBy: vi.fn(async (_query: { where: Record<string, unknown> }) => []),
  queryRaw: vi.fn(async (_strings: TemplateStringsArray, ..._values: unknown[]) => [
    { total: null as string | null },
  ]),
}));

vi.mock("@traceroot/core", () => ({
  prisma: {
    $queryRaw: mocks.queryRaw,
    aIMessage: {
      count: mocks.count,
      aggregate: mocks.aggregate,
      groupBy: mocks.groupBy,
    },
  },
  USAGE_CONFIG: { includedUnits: 50_000 },
  PlanType: { FREE: "free", STARTER: "starter", PRO: "pro", ENTERPRISE: "enterprise" },
  isAiRunBlocked: () => false,
  isRcaRunBlocked: () => false,
  isDetectorRunBlocked: () => false,
  isIngestionBlocked: () => false,
  DETECTOR_HOSTED_LLM_FREE_THRESHOLD: 0,
  AI_RUN_QUOTAS: { free: { included: 30 } },
  RCA_RUN_QUOTAS: { free: { included: 0 } },
  DETECTOR_RUN_QUOTAS: { free: { included: 0 } },
  EVENT_QUOTAS: { free: { included: 50_000 } },
}));

vi.mock("../clickhouse.js", () => ({ getWorkspaceUsageDetails: vi.fn() }));
vi.mock("../usageNotifications.js", () => ({ runUsageQuotaNotifications: vi.fn() }));

import { aggregateMessagesForKind, getOverageSystemModelCost } from "../usageMetering.js";

const WINDOW = {
  createTime: { gte: new Date("2026-08-01T00:00:00Z"), lt: new Date("2026-09-01T00:00:00Z") },
};

describe("run counting with segmented assistant rows", () => {
  beforeEach(() => {
    mocks.count.mockClear();
    mocks.aggregate.mockClear();
    mocks.queryRaw.mockClear();
    mocks.queryRaw.mockResolvedValue([{ total: null }]);
  });

  it("counts a run only when the assistant row carries usage (the final segment)", async () => {
    await aggregateMessagesForKind("ws-1", "chat", WINDOW);
    expect(mocks.count).toHaveBeenCalledTimes(1);
    const where = (mocks.count.mock.calls[0]![0] as PrismaQuery).where;
    expect(where).toMatchObject({
      workspaceId: "ws-1",
      kind: "chat",
      role: "assistant",
      inputTokens: { not: null },
    });
  });

  it("locates the overage cutoff and sums cost in a single query ordered by (create_time, id)", async () => {
    mocks.queryRaw.mockResolvedValueOnce([{ total: "1.250000" }]);

    const cost = await getOverageSystemModelCost(
      "ws-1",
      100,
      WINDOW.createTime.gte,
      WINDOW.createTime.lt,
    );

    expect(cost).toBe(1.25);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = mocks.queryRaw.mock.calls[0]!;
    const sql = strings.join("?").replace(/\s+/g, " ");
    expect(sql).toContain("workspace_id = ?");
    expect(sql).toContain("kind = 'chat'");
    expect(sql).toContain("role = 'assistant'");
    expect(sql).toContain("input_tokens IS NOT NULL");
    expect(sql).toContain("create_time >= ?");
    expect(sql).toContain("create_time < ?");
    expect(sql).toContain("ORDER BY create_time ASC, id ASC OFFSET ?");
    expect(sql).toContain("WHERE is_byok = false");
    expect(values).toEqual(["ws-1", WINDOW.createTime.gte, WINDOW.createTime.lt, 100]);
  });

  it("returns 0 when no overage rows exist", async () => {
    const cost = await getOverageSystemModelCost(
      "ws-1",
      100,
      WINDOW.createTime.gte,
      WINDOW.createTime.lt,
    );
    expect(cost).toBe(0);
  });
});
