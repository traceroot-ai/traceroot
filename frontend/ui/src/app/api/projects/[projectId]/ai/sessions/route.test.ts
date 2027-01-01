import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

const requireAuthMock = vi.fn();
const requireProjectAccessMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
  requireProjectAccess: (...args: unknown[]) => requireProjectAccessMock(...args),
  successResponse: (data: unknown, status = 200) => Response.json(data, { status }),
}));

vi.mock("@traceroot/core", () => ({
  Role: { MEMBER: "MEMBER", ADMIN: "ADMIN" },
}));

vi.mock("@traceroot/core/agent-service", () => ({
  agentRequestHeaders: () => ({ "x-internal-secret": "test" }),
}));

vi.mock("@/lib/demo-agent", () => ({
  demoAgentWriteDenied: () => null,
}));

import { POST } from "./route";

const params = Promise.resolve({ projectId: "p1" });
const makeRequest = (body: unknown) =>
  ({ json: async () => body }) as unknown as Parameters<typeof POST>[0];

describe("POST /api/projects/[projectId]/ai/sessions", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    requireAuthMock.mockReset();
    requireProjectAccessMock.mockReset();
    requireAuthMock.mockResolvedValue({ user: { id: "u1" } });
    requireProjectAccessMock.mockResolvedValue({
      project: { id: "p1", workspaceId: "ws1", name: "proj" },
      membership: { workspaceId: "ws1", userId: "u1", role: "MEMBER" },
    });
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns 400 on malformed or non-object JSON bodies", async () => {
    const badJson = await POST(
      {
        json: async () => {
          throw new SyntaxError("bad json");
        },
      } as unknown as Parameters<typeof POST>[0],
      { params },
    );
    expect(badJson.status).toBe(400);

    const nullBody = await POST(makeRequest(null), { params });
    expect(nullBody.status).toBe(400);

    const arrayBody = await POST(makeRequest([]), { params });
    expect(arrayBody.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards valid session creation payload", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ id: "s1" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const res = await POST(makeRequest({ title: "Debug" }), { params });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "s1" });
  });
});
