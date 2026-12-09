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

const requestLoopRunMock = vi.fn();
vi.mock("@/lib/write-services/loops", () => ({
  requestLoopRun: (...args: unknown[]) => requestLoopRunMock(...args),
}));

vi.mock("@traceroot/core/loops", () => ({
  runToPublic: (run: object) => ({ ...run, public: true }),
}));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

import { POST } from "./route";

const params = { params: Promise.resolve({ id: "loop-1" }) };
const body = { actorUserId: "u1", projectId: "p1", transport: "public-api" };

function makeRequest(payload: unknown) {
  return { json: async () => payload } as unknown as Parameters<typeof POST>[0];
}

beforeEach(() => {
  env.LOOPS_ENABLED = "true";
  requestLoopRunMock.mockReset();
  verifyInternalSecretMock.mockReset();
  verifyInternalSecretMock.mockReturnValue(true);
});

describe("POST /api/internal/write/loops/[id]/runs", () => {
  it("rejects an unauthorized caller before touching the service", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    const res = await POST(makeRequest(body), params);
    expect(res.status).toBe(401);
    expect(requestLoopRunMock).not.toHaveBeenCalled();
  });

  it("answers 404 while Loops are off", async () => {
    env.LOOPS_ENABLED = "false";
    const res = await POST(makeRequest(body), params);
    expect(res.status).toBe(404);
    expect(requestLoopRunMock).not.toHaveBeenCalled();
  });

  it("returns 400 on a bad transport", async () => {
    const res = await POST(makeRequest({ ...body, transport: "email" }), params);
    expect(res.status).toBe(400);
    expect(requestLoopRunMock).not.toHaveBeenCalled();
  });

  it("passes the in-progress conflict and the 404 through", async () => {
    requestLoopRunMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: "A run is in progress",
    });
    let res = await POST(makeRequest(body), params);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "A run is in progress" });

    requestLoopRunMock.mockResolvedValueOnce({ ok: false, status: 404, error: "Loop not found" });
    res = await POST(makeRequest(body), params);
    expect(res.status).toBe(404);
  });

  it("queues the run and answers with its public shape", async () => {
    requestLoopRunMock.mockResolvedValue({
      ok: true,
      created: true,
      data: { id: "run-1", status: "pending" },
    });

    const res = await POST(makeRequest(body), params);

    expect(requestLoopRunMock).toHaveBeenCalledWith({
      actorUserId: "u1",
      projectId: "p1",
      loopId: "loop-1",
      provenance: { transport: "public-api", agentSessionId: null },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      created: true,
      run: { id: "run-1", status: "pending", public: true },
    });
  });
});
