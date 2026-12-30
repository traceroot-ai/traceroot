import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

vi.mock("next/server", () => ({ NextRequest: class {} }));

const requireAuthMock = vi.fn();
const requireProjectAccessMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
  requireProjectAccess: (...args: unknown[]) => requireProjectAccessMock(...args),
  successResponse: (data: unknown, status = 200) => ({
    status,
    json: async () => data,
  }),
  errorResponse: (message: string, status: number) => ({
    status,
    json: async () => ({ error: message }),
  }),
}));

vi.mock("@/env", () => ({ env: { INTERNAL_API_SECRET: "secret" } }));

import { GET } from "./route";

function makeParams(traceId = "trace-1") {
  return { params: Promise.resolve({ projectId: "proj-1", traceId }) };
}

beforeEach(() => {
  requireAuthMock.mockReset();
  requireProjectAccessMock.mockReset();
  requireAuthMock.mockResolvedValue({ user: { id: "user-1" } });
  requireProjectAccessMock.mockResolvedValue({});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/projects/[projectId]/traces/[traceId]/findings", () => {
  it("short-circuits on auth failure before checking project access", async () => {
    const authError = { status: 401 };
    requireAuthMock.mockResolvedValue({ error: authError });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET({} as never, makeParams());

    expect(res).toBe(authError);
    expect(requireProjectAccessMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns the access error when project access is denied", async () => {
    const accessError = { status: 403 };
    requireProjectAccessMock.mockResolvedValue({ error: accessError });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET({} as never, makeParams());

    expect(res).toBe(accessError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([".", ".."])("returns 400 for standalone dot segment traceId %s", async (traceId) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET({} as never, makeParams(traceId));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid trace ID" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards findings from backend and attaches an AbortSignal timeout", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ findings: [{ id: "f-1" }] }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET({} as never, makeParams());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ findings: [{ id: "f-1" }] });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:8000/api/v1/internal/traces/trace-1/findings?project_id=proj-1",
      expect.objectContaining({
        headers: { "X-Internal-Secret": "secret" },
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("returns 502 when backend fetch throws or times out", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED")));

    const res = await GET({} as never, makeParams());

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Failed to reach backend" });
  });

  it("propagates backend HTTP error status via errorResponse", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
      }),
    );

    const res = await GET({} as never, makeParams());

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Backend error" });
  });

  it("returns 502 when backend returns invalid JSON on a 200 response", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => {
          throw new SyntaxError("Unexpected token < in JSON");
        },
      }),
    );

    const res = await GET({} as never, makeParams());

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Invalid backend response" });
  });

  it("aborts the backend fetch when the incoming request signal aborts", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ findings: [] }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await GET({ signal: controller.signal } as never, makeParams());

    expect(res.status).toBe(200);
    const passedSignal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    expect(passedSignal.aborted).toBe(false);
    controller.abort();
    expect(passedSignal.aborted).toBe(true);
  });
});
