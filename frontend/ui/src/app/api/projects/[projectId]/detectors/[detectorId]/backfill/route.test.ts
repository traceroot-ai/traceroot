import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

vi.mock("next/server", () => ({ NextRequest: class {} }));

const detectorFindFirstMock = vi.fn();
vi.mock("@traceroot/core", () => ({
  Role: { VIEWER: "VIEWER", MEMBER: "MEMBER", ADMIN: "ADMIN" },
  prisma: {
    detector: { findFirst: (...args: unknown[]) => detectorFindFirstMock(...args) },
  },
}));

vi.mock("@traceroot/core/detectors", () => ({ USER_DETECTOR_WHERE: { owner: "user" } }));

const requireAuthMock = vi.fn();
const requireProjectAccessMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
  requireProjectAccess: (...args: unknown[]) => requireProjectAccessMock(...args),
  errorResponse: (msg: string, status: number) => ({ status, json: async () => ({ error: msg }) }),
  successResponse: (data: unknown, status = 200) => ({ status, json: async () => data }),
}));

vi.mock("@/env", () => ({ env: { INTERNAL_API_SECRET: "test-secret" } }));

const workspaceRateLimitMock = vi.fn();
vi.mock("@/lib/workspace-rate-limit", () => ({
  withWorkspaceRateLimit: (...args: unknown[]) => workspaceRateLimitMock(...args),
}));

import { POST } from "./route";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

function makeParams() {
  return { params: Promise.resolve({ projectId: "proj-1", detectorId: "det-1" }) };
}

function ok(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

beforeEach(() => {
  detectorFindFirstMock.mockReset();
  requireAuthMock.mockReset();
  requireProjectAccessMock.mockReset();
  fetchMock.mockReset();
  workspaceRateLimitMock.mockReset();
  workspaceRateLimitMock.mockImplementation((_id: unknown, op: () => unknown) => op());
  requireAuthMock.mockResolvedValue({ user: { id: "user-1" } });
  requireProjectAccessMock.mockResolvedValue({
    project: { id: "proj-1", workspaceId: "ws-1", name: "p" },
    membership: { role: "MEMBER" },
  });
  detectorFindFirstMock.mockResolvedValue({ id: "det-1" });
});

describe("POST detector backfill", () => {
  it("queues the ids through the internal endpoint", async () => {
    fetchMock.mockResolvedValue(ok({ ok: true, queued: 2 }));

    const res = await POST(makeRequest({ traceIds: ["t1", "t2"], batchId: "b1" }), makeParams());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ queued: 2 });
    expect(workspaceRateLimitMock).toHaveBeenCalledWith("ws-1", expect.any(Function));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:8000/api/v1/internal/detector-runs/backfill");
    expect(init.method).toBe("POST");
    expect(init.headers["X-Internal-Secret"]).toBe("test-secret");
    expect(JSON.parse(init.body)).toEqual({
      projectId: "proj-1",
      detectorId: "det-1",
      traceIds: ["t1", "t2"],
      batchId: "b1",
    });
  });

  it("404s when the detector is not in the project", async () => {
    detectorFindFirstMock.mockResolvedValue(null);

    const res = await POST(makeRequest({ traceIds: ["t1"], batchId: "b1" }), makeParams());

    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(detectorFindFirstMock).toHaveBeenCalledWith({
      where: { id: "det-1", projectId: "proj-1", owner: "user" },
      select: { id: true },
    });
  });

  it("rejects a missing batch id", async () => {
    const res = await POST(makeRequest({ traceIds: ["t1"] }), makeParams());

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an empty id list", async () => {
    const res = await POST(makeRequest({ traceIds: [], batchId: "b1" }), makeParams());

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a batch id BullMQ cannot use as a job id", async () => {
    const res = await POST(makeRequest({ traceIds: ["t1"], batchId: "bad:id" }), makeParams());

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an oversized trace id", async () => {
    const res = await POST(
      makeRequest({ traceIds: ["t".repeat(257)], batchId: "b1" }),
      makeParams(),
    );

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects more ids than the cap", async () => {
    const traceIds = Array.from({ length: 201 }, (_, i) => `t${i}`);

    const res = await POST(makeRequest({ traceIds, batchId: "b1" }), makeParams());

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps a backend 404 to 404", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });

    const res = await POST(makeRequest({ traceIds: ["t1"], batchId: "b1" }), makeParams());

    expect(res.status).toBe(404);
  });

  it("maps a backend failure to 502", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });

    const res = await POST(makeRequest({ traceIds: ["t1"], batchId: "b1" }), makeParams());

    expect(res.status).toBe(502);
  });

  it("maps a transport failure to 502", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));

    const res = await POST(makeRequest({ traceIds: ["t1"], batchId: "b1" }), makeParams());

    expect(res.status).toBe(502);
  });
});
