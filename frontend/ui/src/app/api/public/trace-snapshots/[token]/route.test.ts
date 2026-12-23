import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ find: vi.fn(), project: vi.fn() }));
vi.mock("@traceroot/core", () => ({
  prisma: {
    traceSnapshot: { findUnique: mocks.find },
    project: { findUnique: mocks.project },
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
  mocks.project.mockResolvedValue({ id: "p1" });
});
it("returns a snapshot without authentication", async () => {
  mocks.find.mockResolvedValue({
    projectId: "p1",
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
    expiresAt: new Date(Date.now() + 60000),
  });
  mocks.project.mockResolvedValue(null);
  expect((await read()).status).toBe(404);
  expect(mocks.project).toHaveBeenCalledWith({
    where: { id: "p1", deleteTime: null },
    select: { id: true },
  });
  expect(mocks.find).toHaveBeenCalledWith({ where: { tokenHash: tokenHash(token) } });
});
