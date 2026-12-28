import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ find: vi.fn(), project: vi.fn(), deletion: vi.fn() }));
vi.mock("@traceroot/core", () => ({
  prisma: {
    traceSnapshot: { findUnique: mocks.find },
    project: { findUnique: mocks.project },
    traceDeletion: { findFirst: mocks.deletion },
  },
}));
import { GET } from "./route";
import { tokenHash } from "@/lib/trace-snapshot";
const token = "a".repeat(43);
const read = (value = token) =>
  GET(new Request("https://example.com"), {
    params: Promise.resolve({ token: value }),
  });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.project.mockResolvedValue({ id: "p1", traceTtlDays: null });
  mocks.deletion.mockResolvedValue(null);
});
it("returns a snapshot without authentication", async () => {
  mocks.find.mockResolvedValue({
    projectId: "p1",
    traceId: "t1",
    expiresAt: new Date(Date.now() + 60000),
    snapshot: { spans: [] },
  });
  const res = await read();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ spans: [] });
  expect(res.headers.get("cache-control")).toContain("no-store");
});
it("returns 404 for invalid, revoked and expired tokens", async () => {
  expect((await read("../invalid")).status).toBe(404);
  mocks.find.mockResolvedValue(null);
  expect((await read()).status).toBe(404);
  mocks.find.mockResolvedValue({ expiresAt: new Date(0) });
  expect((await read()).status).toBe(404);
  expect(mocks.find).toHaveBeenCalledWith({ where: { tokenHash: tokenHash(token) } });
});
it("hides deleted projects", async () => {
  mocks.find.mockResolvedValue({
    projectId: "p1",
    traceId: "t1",
    expiresAt: new Date(Date.now() + 60000),
  });
  mocks.project.mockResolvedValue(null);
  expect((await read()).status).toBe(404);
  expect(mocks.project).toHaveBeenCalledWith({
    where: { id: "p1", deleteTime: null },
    select: { id: true, traceTtlDays: true },
  });
  expect(mocks.find).toHaveBeenCalledWith({ where: { tokenHash: tokenHash(token) } });
});

it("hides snapshots as soon as their source trace is covered by a deletion", async () => {
  mocks.find.mockResolvedValue({
    projectId: "p1",
    traceId: "t1",
    expiresAt: new Date(Date.now() + 60000),
    snapshot: { spans: [] },
  });
  mocks.deletion.mockResolvedValue({ id: "deletion" });
  expect((await read()).status).toBe(404);
  expect(mocks.deletion).toHaveBeenCalledWith({
    where: { projectId: "p1", traceIds: { has: "t1" } },
    select: { id: true },
  });
});
it("fails closed when the deletion lookup fails", async () => {
  mocks.find.mockResolvedValue({
    projectId: "p1",
    traceId: "t1",
    expiresAt: new Date(Date.now() + 60000),
    snapshot: { spans: [] },
  });
  mocks.deletion.mockRejectedValue(new Error("database unavailable"));
  const response = await read();
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "Failed to load snapshot" });
  expect(response.headers.get("cache-control")).toContain("no-store");
});

it("hides snapshots when a shorter project TTL has expired", async () => {
  mocks.find.mockResolvedValue({
    projectId: "p1",
    traceId: "t1",
    expiresAt: new Date(Date.now() + 60000),
    snapshot: { start: new Date(Date.now() - 2 * 86400000).toISOString(), spans: [] },
  });
  mocks.project.mockResolvedValue({ id: "p1", traceTtlDays: 1 });
  expect((await read()).status).toBe(404);
  expect(mocks.deletion).not.toHaveBeenCalled();
});

it.each(["snapshot", "project"] as const)(
  "returns a generic error when the %s lookup fails",
  async (lookup) => {
    mocks.find.mockResolvedValue({
      projectId: "p1",
      traceId: "t1",
      expiresAt: new Date(Date.now() + 60000),
    });
    (lookup === "snapshot" ? mocks.find : mocks.project).mockRejectedValue(
      new Error("database unavailable"),
    );
    const response = await read();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to load snapshot" });
  },
);
