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

const createLoopMock = vi.fn();
vi.mock("@/lib/write-services/loops", () => ({
  createLoop: (...args: unknown[]) => createLoopMock(...args),
}));

const getLoopSummaryMock = vi.fn();
vi.mock("@traceroot/core", () => ({ prisma: {} }));
vi.mock("@traceroot/core/loops", () => ({
  getLoopSummary: (...args: unknown[]) => getLoopSummaryMock(...args),
  loopToPublic: (loop: object) => ({ ...loop, public: true }),
}));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

import { POST } from "./route";

const validBody = {
  actorUserId: "u1",
  projectId: "p1",
  transport: "public-api",
  name: "Nightly triage",
  instructions: "Flag failed tool calls",
  schedule: { kind: "interval", intervalHours: 6 },
};

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

beforeEach(() => {
  env.LOOPS_ENABLED = "true";
  createLoopMock.mockReset();
  getLoopSummaryMock.mockReset();
  verifyInternalSecretMock.mockReset();
  verifyInternalSecretMock.mockReturnValue(true);
});

describe("POST /api/internal/write/loops", () => {
  it("rejects an unauthorized caller before saying whether Loops are on", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    env.LOOPS_ENABLED = "false";

    const res = await POST(makeRequest(validBody));

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expect(createLoopMock).not.toHaveBeenCalled();
  });

  it("answers 404 while Loops are off", async () => {
    env.LOOPS_ENABLED = "false";

    const res = await POST(makeRequest(validBody));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Loops are not enabled on this deployment" });
    expect(createLoopMock).not.toHaveBeenCalled();
  });

  it("returns 400 when the envelope is incomplete", async () => {
    const { projectId: _dropped, ...rest } = validBody;

    const res = await POST(makeRequest(rest));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "projectId is required" });
    expect(createLoopMock).not.toHaveBeenCalled();
  });

  it("passes a service conflict through, such as the Loop cap", async () => {
    createLoopMock.mockResolvedValue({
      ok: false,
      status: 409,
      error: "This project has reached its limit of Loops",
    });

    const res = await POST(makeRequest(validBody));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This project has reached its limit of Loops" });
  });

  it("passes the whole body to the service and answers with the public Loop", async () => {
    createLoopMock.mockResolvedValue({ ok: true, data: { id: "loop-1" } });
    getLoopSummaryMock.mockResolvedValue({ id: "loop-1", name: "Nightly triage" });

    const body = { ...validBody, agentSessionId: "as1" };
    const res = await POST(makeRequest(body));

    expect(createLoopMock).toHaveBeenCalledWith({
      actorUserId: "u1",
      projectId: "p1",
      body,
      provenance: { transport: "public-api", agentSessionId: "as1" },
    });
    expect(getLoopSummaryMock).toHaveBeenCalledWith({}, "p1", "loop-1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      created: true,
      loop: { id: "loop-1", name: "Nightly triage", public: true },
    });
  });
});
