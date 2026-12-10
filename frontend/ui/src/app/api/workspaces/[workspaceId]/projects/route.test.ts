import { describe, it, expect, vi, beforeEach } from "vitest";

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

type MockResponse = { status: number; json: () => Promise<unknown> };

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));

const { projectCreateMock, findCreator } = vi.hoisted(() => ({
  projectCreateMock: vi.fn(),
  findCreator: vi.fn(),
}));
vi.mock("@traceroot/core", () => {
  const project = { create: projectCreateMock };
  const workspaceMember = { findFirst: findCreator };
  return {
    Role: { VIEWER: "VIEWER", MEMBER: "MEMBER", ADMIN: "ADMIN" },
    prisma: {
      project,
      // The route creates the project and seeds its Default dashboard in one
      // transaction; the seed itself is covered by its own tests.
      $transaction: (fn: (tx: unknown) => unknown) => fn({ project, workspaceMember }),
    },
  };
});
vi.mock("@/lib/dashboard-seed", () => ({ seedDefaultDashboard: vi.fn() }));

const requireAuthMock = vi.fn();
const requireWorkspaceMembershipMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
  requireWorkspaceMembership: (...args: unknown[]) => requireWorkspaceMembershipMock(...args),
  errorResponse: (msg: string, status: number) => ({
    status,
    json: async () => ({ error: msg }),
  }),
  successResponse: (data: unknown, status = 200) => ({
    status,
    json: async () => data,
  }),
}));

import { POST } from "./route";

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

function makeParams(workspaceId = "ws-1") {
  return { params: Promise.resolve({ workspaceId }) };
}

beforeEach(() => {
  projectCreateMock.mockReset();
  findCreator.mockReset().mockResolvedValue({ id: "m1", user: { email: "creator@example.com" } });
  requireAuthMock.mockReset();
  requireAuthMock.mockResolvedValue({ user: { id: "user-1" } });
  requireWorkspaceMembershipMock.mockReset();
  requireWorkspaceMembershipMock.mockResolvedValue({ membership: { role: "MEMBER" } });
});

describe("POST /api/workspaces/[workspaceId]/projects", () => {
  it("creates the project with 201 and returns its payload", async () => {
    const createTime = new Date("2026-09-02T12:00:00Z");
    projectCreateMock.mockResolvedValue({
      id: "p1",
      name: "Checkout",
      traceTtlDays: null,
      createTime,
    });
    const res = (await POST(makeRequest({ name: "Checkout" }), makeParams())) as MockResponse;
    expect(res.status).toBe(201);
    expect(findCreator).toHaveBeenCalledWith({
      where: {
        workspaceId: "ws-1",
        userId: "user-1",
        user: {
          OR: [
            { accounts: { none: {} } },
            { accounts: { some: { providerId: { not: "agentid" } } } },
          ],
        },
      },
      select: { id: true, user: { select: { email: true } } },
    });
    expect(projectCreateMock).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: "ws-1",
        name: "Checkout",
        alertConfig: {
          create: { autoRecipientMemberId: "m1", autoRecipientEmail: "creator@example.com" },
        },
      }),
    });
    expect(await res.json()).toEqual({
      id: "p1",
      name: "Checkout",
      trace_ttl_days: null,
      access_key_count: 0,
      create_time: createTime,
    });
  });

  it("maps a duplicate live name (Prisma P2002) to 409 instead of 500", async () => {
    projectCreateMock.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );
    const res = (await POST(makeRequest({ name: "Checkout" }), makeParams())) as MockResponse;
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      "A project with this name already exists",
    );
  });

  it("propagates non-P2002 create failures", async () => {
    projectCreateMock.mockRejectedValue(new Error("connection lost"));
    await expect(POST(makeRequest({ name: "Checkout" }), makeParams())).rejects.toThrow(
      "connection lost",
    );
  });
});
