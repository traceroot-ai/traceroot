import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));

const createMock = vi.fn();
vi.mock("@traceroot/core", () => ({
  Role: { VIEWER: "VIEWER", MEMBER: "MEMBER", ADMIN: "ADMIN" },
  prisma: {
    accessKey: {
      create: (...args: unknown[]) => createMock(...args),
    },
  },
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () => ({ user: { id: "user-1" } }),
  requireProjectAccess: async () => ({
    project: { id: "proj-1", workspaceId: "ws-1" },
    membership: { role: "MEMBER" },
  }),
  errorResponse: (error: string, status: number) => ({
    status,
    json: async () => ({ error }),
  }),
  successResponse: (data: unknown) => ({
    status: 200,
    json: async () => data,
  }),
}));

vi.mock("@/lib/demo-workspace", () => ({
  DEMO_VIEWER_FORBIDDEN: "Forbidden",
  isDemoViewer: () => false,
}));

vi.mock("@/lib/posthog-server", () => ({
  captureServerEvent: vi.fn(),
}));

import { POST } from "./route";

type MockResponse = { status: number; json: () => Promise<unknown> };

async function postKey(body: Record<string, unknown>) {
  return (await POST({ json: async () => body } as Parameters<typeof POST>[0], {
    params: Promise.resolve({ projectId: "proj-1" }),
  })) as unknown as MockResponse;
}

beforeEach(() => {
  createMock.mockReset();
  createMock.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: data.id,
    keyHint: data.keyHint,
    name: data.name,
    expireTime: data.expireTime,
    createTime: new Date("2026-01-01T00:00:00Z"),
  }));
});

describe("POST /api/projects/[projectId]/api-keys", () => {
  it.each([
    ["omitted scope", { name: "SDK key" }],
    ["explicit ingest scope", { name: "SDK key", scope: "ingest" }],
  ])("accepts %s and mints an ingest key", async (_label, body) => {
    const res = await postKey(body);

    expect(res.status).toBe(201);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock).toHaveBeenCalledWith({
      data: expect.objectContaining({ projectId: "proj-1", name: "SDK key", scope: "ingest" }),
    });
  });

  it.each(["read", "admin"])("rejects scope %j with 400 before minting a key", async (scope) => {
    const res = await postKey({ name: "Key", scope });

    expect(res.status).toBe(400);
    expect(createMock).not.toHaveBeenCalled();
  });
});
