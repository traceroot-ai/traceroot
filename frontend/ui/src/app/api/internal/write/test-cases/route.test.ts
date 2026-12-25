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

const { saveMock, TraceStoreUnavailable } = vi.hoisted(() => ({
  saveMock: vi.fn(),
  TraceStoreUnavailable: class TraceStoreUnavailable extends Error {},
}));
vi.mock("@/lib/write-services/test-cases", () => ({
  TraceStoreUnavailable,
  saveTraceAsTestCase: (...args: unknown[]) => saveMock(...args),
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
  datasetId: "ds_client",
  traceId: "tr_1",
};

const saved = {
  testCase: {
    testCaseId: "tc_1",
    datasetId: "ds_client",
    review: "needs_review",
    expectedSet: false,
    captureReason: "manual",
    sourceTraceId: "tr_1",
    sourceSpanId: "sp_root",
    sourceSpanName: "support-agent",
    sourceSpanKind: "AGENT",
    inputPreview: "Where is my refund?",
  },
  dataset: { id: "ds_row", name: "Support" },
  datasetVersionId: "dv2",
  versionNumber: 2,
};

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

function invalidJsonRequest() {
  return {
    json: async () => {
      throw new SyntaxError("Unexpected token");
    },
  } as unknown as Parameters<typeof POST>[0];
}

beforeEach(() => {
  saveMock.mockReset();
  verifyInternalSecretMock.mockReset();
  verifyInternalSecretMock.mockReturnValue(true);
});

describe("POST /api/internal/write/test-cases", () => {
  it("rejects a caller without the internal secret", async () => {
    verifyInternalSecretMock.mockReturnValue(false);

    const res = await POST(makeRequest(validBody));

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("rejects a body that is not JSON", async () => {
    const res = await POST(invalidJsonRequest());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid JSON" });
  });

  it.each([
    ["projectId", "projectId is required"],
    ["actorUserId", "actorUserId is required"],
    ["datasetId", "datasetId is required"],
    ["traceId", "traceId is required"],
  ])("returns 400 when %s is missing", async (field, message) => {
    const body: Record<string, unknown> = { ...validBody };
    delete body[field];

    const res = await POST(makeRequest(body));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: message });
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("returns 400 for an unknown transport or an empty span ID", async () => {
    expect((await POST(makeRequest({ ...validBody, transport: "cli" }))).status).toBe(400);
    expect((await POST(makeRequest({ ...validBody, spanId: "" }))).status).toBe(400);
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("passes the fields and provenance to the service and answers 200 with the case", async () => {
    saveMock.mockResolvedValue({ ok: true, created: true, data: saved });

    const body = {
      ...validBody,
      transport: "agent",
      agentSessionId: "as1",
      spanId: "sp_root",
      expected: "Refunds take 5 days",
      metadata: { ticket: "T-1" },
    };
    const res = await POST(makeRequest(body));

    expect(saveMock).toHaveBeenCalledWith({
      actorUserId: "u1",
      projectId: "p1",
      datasetId: "ds_client",
      traceId: "tr_1",
      spanId: "sp_root",
      expected: "Refunds take 5 days",
      metadata: { ticket: "T-1" },
      provenance: { transport: "agent", agentSessionId: "as1" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      created: true,
      testCase: saved.testCase,
      dataset: { id: "ds_row", name: "Support" },
      datasetVersionId: "dv2",
      versionNumber: 2,
    });
  });

  it("accepts null for the optional fields", async () => {
    saveMock.mockResolvedValue({ ok: true, created: true, data: saved });

    const res = await POST(
      makeRequest({ ...validBody, spanId: null, expected: null, metadata: null }),
    );

    expect(res.status).toBe(200);
    expect(saveMock.mock.calls[0][0]).toMatchObject({
      spanId: null,
      expected: null,
      metadata: null,
    });
  });

  it("answers an already saved case with 200 and created false", async () => {
    saveMock.mockResolvedValue({ ok: true, created: false, data: saved });

    const res = await POST(makeRequest(validBody));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      created: false,
      testCase: saved.testCase,
      dataset: { id: "ds_row", name: "Support" },
      datasetVersionId: "dv2",
      versionNumber: 2,
    });
  });

  it.each([
    [400, "The span has no input to save as a test case"],
    [403, "Data outside retention window"],
    [404, "Trace not found"],
    [409, "This span is already saved as test case tc_1 with a different expected output"],
  ])("passes a service %i through with its message", async (status, error) => {
    saveMock.mockResolvedValue({ ok: false, status, error });

    const res = await POST(makeRequest(validBody));

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error });
  });

  it("answers 503 when the trace store is unavailable", async () => {
    saveMock.mockRejectedValue(new TraceStoreUnavailable("The trace store answered 500"));

    const res = await POST(makeRequest(validBody));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "The trace store is unavailable; please retry" });
  });
});
