import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

const requireAuthMock = vi.fn();
const requireProjectAccessMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
  requireProjectAccess: (...args: unknown[]) => requireProjectAccessMock(...args),
}));

import { POST } from "./route";

const params = Promise.resolve({ projectId: "p1", sessionId: "s1" });

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

describe("POST /api/projects/[projectId]/ai/sessions/[sessionId]/stop", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    requireAuthMock.mockReset();
    requireProjectAccessMock.mockReset();
    requireAuthMock.mockResolvedValue({ user: { id: "u1" } });
    requireProjectAccessMock.mockResolvedValue({
      project: { id: "p1", workspaceId: "ws1", name: "proj" },
      membership: { role: "MEMBER" },
    });
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("forwards only the turn, with the caller's identity, and passes the answer through", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ stopped: true, settled: true }), { status: 200 }),
    );

    const res = await POST(makeRequest({ turnId: "t1", extra: "dropped" }), { params });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stopped: true, settled: true });
    expect(requireProjectAccessMock).toHaveBeenCalledWith("u1", "p1", "MEMBER");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/api/v1/projects/p1/sessions/s1/stop");
    expect((init.headers as Record<string, string>)["x-user-id"]).toBe("u1");
    expect(JSON.parse(String(init.body))).toEqual({ turnId: "t1" });
  });

  it("rejects a caller without project access before reaching the service", async () => {
    requireProjectAccessMock.mockResolvedValue({ error: new Response(null, { status: 404 }) });

    const res = await POST(makeRequest({ turnId: "t1" }), { params });
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
