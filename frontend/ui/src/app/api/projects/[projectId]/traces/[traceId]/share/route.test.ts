import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  access: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
  remove: vi.fn(),
  count: vi.fn(),
  lock: vi.fn(),
  deletion: vi.fn(),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: mocks.auth,
  requireProjectAccess: mocks.access,
}));
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (fn: unknown) => fn,
}));
vi.mock("@traceroot/core", () => ({
  prisma: {
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        $queryRaw: mocks.lock,
        traceDeletion: { findFirst: mocks.deletion },
        traceSnapshot: { create: mocks.create, deleteMany: mocks.remove, count: mocks.count },
      }),
    traceSnapshot: {
      create: mocks.create,
      findMany: mocks.list,
      deleteMany: mocks.remove,
    },
  },
}));

import { POST, GET, DELETE } from "./route";

const context = { params: Promise.resolve({ projectId: "p1", traceId: "t1" }) };
const request = (method: string) =>
  new NextRequest("https://example.com/api/share", {
    method,
    headers: { origin: "https://example.com", cookie: "session=test" },
  });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "u1" } });
  mocks.access.mockResolvedValue({ project: { id: "p1" } });
  mocks.lock.mockResolvedValue([{ id: "p1", trace_ttl_days: null }]);
  mocks.count.mockResolvedValue(0);
  mocks.deletion.mockResolvedValue(null);
});
describe("share management", () => {
  function mockTrace() {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json(
          {
            project_id: "p1",
            trace_id: "t1",
            spans: [],
          },
          { headers: { "X-Trace-Retention-Expires-At": "unlimited" } },
        ),
      ),
    );
  }

  it.each([
    { deadline: "soon", status: 201 },
    { deadline: "expired", status: 403 },
    { deadline: "missing", status: 502 },
    { deadline: "invalid", status: 502 },
  ])("enforces the $deadline retention deadline", async ({ deadline, status }) => {
    const soon = new Date(Date.now() + 3600000).toISOString();
    const value =
      deadline === "soon"
        ? soon
        : deadline === "expired"
          ? new Date(0).toISOString()
          : deadline === "invalid"
            ? "bad"
            : null;
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json(
            { project_id: "p1", trace_id: "t1", spans: [] },
            { headers: value ? { "X-Trace-Retention-Expires-At": value } : {} },
          ),
        ),
    );
    try {
      const response = await POST(request("POST"), context);
      expect(response.status).toBe(status);
      if (status === 201) {
        expect((await response.json()).expiresAt).toBe(soon);
        expect(mocks.create.mock.calls[0][0].data.expiresAt.toISOString()).toBe(soon);
      } else {
        expect(mocks.create).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prunes expired rows for this trace before creating a link", async () => {
    mockTrace();
    try {
      expect((await POST(request("POST"), context)).status).toBe(201);
      expect(mocks.remove).toHaveBeenCalledWith({
        where: { projectId: "p1", traceId: "t1", expiresAt: { lte: expect.any(Date) } },
      });
      expect(mocks.remove.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.count.mock.invocationCallOrder[0],
      );
      expect(mocks.remove.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.create.mock.invocationCallOrder[0],
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects a sixth active link without storing another snapshot", async () => {
    mockTrace();
    mocks.count.mockResolvedValue(5);
    try {
      const response = await POST(request("POST"), context);
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining("5 active") });
      expect(mocks.lock).toHaveBeenCalledOnce();
      expect(mocks.lock.mock.calls[0][0].join(" ")).toMatch(/FROM projects[\s\S]*FOR UPDATE/);
      expect(mocks.count).toHaveBeenCalledWith({
        where: { projectId: "p1", traceId: "t1", expiresAt: { gt: expect.any(Date) } },
      });
      expect(mocks.create).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("creates an allowlisted snapshot after checking membership", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json(
          {
            project_id: "p1",
            trace_id: "t1",
            trace_start_time: "2026-01-01T00:00:00Z",
            spans: [{ span_id: "s1", span_kind: "LLM", input: "secret" }],
          },
          { headers: { "X-Trace-Retention-Expires-At": "unlimited" } },
        ),
      ),
    );
    try {
      const response = await POST(request("POST"), context);
      expect(response.status).toBe(201);
      expect(mocks.access).toHaveBeenCalledWith("u1", "p1", "MEMBER");
      const data = mocks.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        projectId: "p1",
        traceId: "t1",
        createdBy: "u1",
      });
      expect(JSON.stringify(data.snapshot)).not.toContain("secret");
      expect((await response.json()).path).toMatch(/^\/share\/trace\/[\w-]{43}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["POST", "GET", "DELETE"] as const)("denies unauthenticated %s", async (method) => {
    mocks.auth.mockResolvedValue({
      error: NextResponse.json({}, { status: 401 }),
    });
    const handler = { POST, GET, DELETE }[method];
    expect((await handler(request(method), context)).status).toBe(401);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it.each(["POST", "DELETE"] as const)("denies cross-project %s", async (method) => {
    mocks.access.mockResolvedValue({
      error: NextResponse.json({}, { status: 403 }),
    });
    const handler = { POST, DELETE }[method];
    expect((await handler(request(method), context)).status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("lists only active links for the requested trace", async () => {
    mocks.list.mockResolvedValue([]);
    expect((await GET(request("GET"), context)).status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith({
      where: { projectId: "p1", traceId: "t1", expiresAt: { gt: expect.any(Date) } },
      select: { createdAt: true, expiresAt: true },
    });
  });

  it.each([1, 0])("caps expiry at the project TTL of %i days when enabled", async (ttl) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
    const now = Date.now();
    const start = new Date(now - 23 * 3600000);
    mocks.lock.mockResolvedValue([{ id: "p1", trace_ttl_days: ttl }]);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json(
          {
            project_id: "p1",
            trace_id: "t1",
            trace_start_time: start.toISOString(),
            spans: [],
          },
          { headers: { "X-Trace-Retention-Expires-At": "unlimited" } },
        ),
      ),
    );
    try {
      const response = await POST(request("POST"), context);
      expect(response.status).toBe(201);
      const expected = ttl ? start.getTime() + 86400000 : now + 7 * 86400000;
      expect((await response.json()).expiresAt).toBe(new Date(expected).toISOString());
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
  it("does not recreate a snapshot for a trace covered by a deletion", async () => {
    mockTrace();
    mocks.deletion.mockResolvedValue({ id: "deletion" });
    try {
      expect((await POST(request("POST"), context)).status).toBe(404);
      expect(mocks.deletion).toHaveBeenCalledWith({
        where: { projectId: "p1", traceIds: { has: "t1" } },
        select: { id: true },
      });
      expect(mocks.create).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("revokes only the requested project and trace", async () => {
    expect((await DELETE(request("DELETE"), context)).status).toBe(200);
    expect(mocks.access).toHaveBeenCalledWith("u1", "p1", "MEMBER");
    expect(mocks.remove).toHaveBeenCalledWith({
      where: { projectId: "p1", traceId: "t1" },
    });
  });
  it.each(["POST", "DELETE"] as const)("rejects cross-origin %s", async (method) => {
    const req = new NextRequest("https://example.com/api/share", {
      method,
      headers: { origin: "https://evil.example" },
    });
    expect((await { POST, DELETE }[method](req, context)).status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.lock).not.toHaveBeenCalled();
  });
});
