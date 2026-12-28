import { expect, it, vi } from "vitest";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@traceroot/core", () => ({ prisma: { $executeRaw: execute } }));

import { cleanupTraceSnapshots } from "./trace-snapshot-cleanup";

it("deletes a bounded batch of expired snapshots while skipping locked rows", async () => {
  execute.mockResolvedValue(12);
  expect(await cleanupTraceSnapshots()).toBe(12);
  const sql = execute.mock.calls[0][0].join(" ");
  expect(sql).toMatch(/DELETE FROM trace_snapshots/);
  expect(sql).toMatch(/expires_at <= now\(\)/);
  expect(sql).toMatch(/LIMIT 1000\s+FOR UPDATE SKIP LOCKED/);
});
