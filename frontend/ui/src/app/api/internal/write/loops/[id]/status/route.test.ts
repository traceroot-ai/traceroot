import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));
const env = vi.hoisted(() => ({ LOOPS_ENABLED: "true" }));
vi.mock("@/env", () => ({ env }));

const setLoopStatusMock = vi.fn();
vi.mock("@/lib/write-services/loops", () => ({
  setLoopStatus: (...args: unknown[]) => setLoopStatusMock(...args),
}));

const getPublicLoopMock = vi.fn();
vi.mock("@traceroot/core", () => ({ prisma: {} }));
vi.mock("@traceroot/core/loops", () => ({
  getPublicLoop: (...args: unknown[]) => getPublicLoopMock(...args),
}));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

import { prisma } from "@traceroot/core";
import { PATCH } from "./route";

const params = { params: Promise.resolve({ id: "loop-1" }) };
const body = { actorUserId: "u1", projectId: "p1", transport: "agent", status: "paused" };

function makeRequest(payload: unknown) {
  return { json: async () => payload } as unknown as Parameters<typeof PATCH>[0];
}

beforeEach(() => {
  env.LOOPS_ENABLED = "true";
  setLoopStatusMock.mockReset();
  getPublicLoopMock.mockReset();
  verifyInternalSecretMock.mockReset();
  verifyInternalSecretMock.mockReturnValue(true);
});

describe("PATCH /api/internal/write/loops/[id]/status", () => {
  it("rejects an unauthorized caller before touching the service", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    const res = await PATCH(makeRequest(body), params);
    expect(res.status).toBe(401);
    expect(setLoopStatusMock).not.toHaveBeenCalled();
  });

  it("answers 404 while Loops are off", async () => {
    env.LOOPS_ENABLED = "false";
    const res = await PATCH(makeRequest(body), params);
    expect(res.status).toBe(404);
    expect(setLoopStatusMock).not.toHaveBeenCalled();
  });

  it("returns 400 when the status is missing", async () => {
    const { status: _dropped, ...rest } = body;
    const res = await PATCH(makeRequest(rest), params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "status is required" });
    expect(setLoopStatusMock).not.toHaveBeenCalled();
  });

  it.each(["paused_by_system", "PAUSED", "deleted"])("refuses status %s with a 400", async (s) => {
    const res = await PATCH(makeRequest({ ...body, status: s }), params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'status must be "active" or "paused"' });
    expect(setLoopStatusMock).not.toHaveBeenCalled();
  });

  it.each([
    ["active", "resume"],
    ["paused", "pause"],
  ])("maps status %s to the %s action", async (status, action) => {
    setLoopStatusMock.mockResolvedValue({ ok: true, data: { id: "loop-1" }, changed: ["status"] });
    getPublicLoopMock.mockResolvedValue({ id: "loop-1", status });

    const res = await PATCH(makeRequest({ ...body, status, agentSessionId: "as1" }), params);

    expect(setLoopStatusMock).toHaveBeenCalledWith({
      actorUserId: "u1",
      projectId: "p1",
      loopId: "loop-1",
      action,
      provenance: { transport: "agent", agentSessionId: "as1" },
    });
    expect(getPublicLoopMock).toHaveBeenCalledWith(prisma, "p1", "loop-1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      updated: true,
      changed: ["status"],
      loop: { id: "loop-1", status },
    });
  });

  it("passes the service's 404 through", async () => {
    setLoopStatusMock.mockResolvedValue({ ok: false, status: 404, error: "Loop not found" });
    const res = await PATCH(makeRequest(body), params);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Loop not found" });
  });
});
