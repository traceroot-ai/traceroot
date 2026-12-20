import { describe, it, expect, vi, beforeEach } from "vitest";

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

vi.mock("@/env", () => ({ env: { INTERNAL_API_SECRET: "test-secret" } }));

const getRequestSessionMock = vi.fn();
vi.mock("@/lib/request-session", () => ({
  getRequestSession: (...args: unknown[]) => getRequestSessionMock(...args),
}));

const memberFindUniqueMock = vi.fn();
const keyCreateMock = vi.fn();
const keyFindManyMock = vi.fn();
vi.mock("@traceroot/core", () => {
  const ROLE_ORDER = ["VIEWER", "MEMBER", "ADMIN"];
  return {
    Role: { VIEWER: "VIEWER", MEMBER: "MEMBER", ADMIN: "ADMIN" },
    hasMinRole: (userRole: string, minRole: string) =>
      ROLE_ORDER.indexOf(userRole) >= ROLE_ORDER.indexOf(minRole),
    prisma: {
      project: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          where.id === "proj-1" ? { id: "proj-1", workspaceId: "ws-1", name: "checkout" } : null,
      },
      workspaceMember: { findUnique: (...args: unknown[]) => memberFindUniqueMock(...args) },
      accessKey: {
        create: (...args: unknown[]) => keyCreateMock(...args),
        findMany: (...args: unknown[]) => keyFindManyMock(...args),
      },
    },
  };
});

import { GET, POST } from "./route";
import { POST as createReadOnlyKey } from "./read-only/route";

type MockResponse = { status: number; json: () => Promise<Record<string, unknown>> };

const params = { params: Promise.resolve({ projectId: "proj-1" }) };

async function create(body: unknown, handler = POST) {
  const request = { json: async () => body } as unknown as Parameters<typeof POST>[0];
  return (await handler(request, params)) as unknown as MockResponse;
}

async function list() {
  return (await GET({} as Parameters<typeof GET>[0], params)) as unknown as MockResponse;
}

beforeEach(() => {
  getRequestSessionMock.mockReset();
  memberFindUniqueMock.mockReset();
  keyCreateMock.mockReset();
  keyFindManyMock.mockReset();
  getRequestSessionMock.mockResolvedValue({ user: { id: "u1" } });
  memberFindUniqueMock.mockResolvedValue({ workspaceId: "ws-1", userId: "u1", role: "MEMBER" });
  keyCreateMock.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...data,
    createTime: new Date("2026-12-15T00:00:00Z"),
  }));
});

describe("POST /api/projects/[projectId]/api-keys", () => {
  it("defaults a new key to ingest when no scope is asked for", async () => {
    const res = await create({ name: "Production" });

    expect(res.status).toBe(201);
    expect(keyCreateMock.mock.calls[0][0].data.scope).toBe("ingest");
    expect((await res.json()).scope).toBe("ingest");
  });

  it("lets a member mint a read-only key and stores read", async () => {
    const res = await create({ name: "Exports", scope: "read" });

    expect(res.status).toBe(201);
    expect(keyCreateMock.mock.calls[0][0].data.scope).toBe("read");
    expect((await res.json()).scope).toBe("read");
  });

  it("mints an explicit ingest key", async () => {
    const res = await create({ name: "Production", scope: "ingest" });

    expect(res.status).toBe(201);
    expect(keyCreateMock.mock.calls[0][0].data.scope).toBe("ingest");
  });

  it.each(["admin", "superuser", "READ"])(
    "refuses scope %s with a 400 and mints nothing",
    async (scope) => {
      memberFindUniqueMock.mockResolvedValue({ workspaceId: "ws-1", userId: "u1", role: "ADMIN" });

      const res = await create({ name: "x", scope });

      expect(res.status).toBe(400);
      expect(keyCreateMock).not.toHaveBeenCalled();
    },
  );

  it("refuses a viewer any key, read-only included", async () => {
    memberFindUniqueMock.mockResolvedValue({ workspaceId: "ws-1", userId: "u1", role: "VIEWER" });

    const res = await create({ name: "x", scope: "read" });

    expect(res.status).toBe(403);
    expect(keyCreateMock).not.toHaveBeenCalled();
  });

  it("refuses an expire_time in the past with a 400 and mints nothing", async () => {
    const res = await create({ name: "x", expire_time: "2020-01-01T00:00:00Z" });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("expire_time must be in the future");
    expect(keyCreateMock).not.toHaveBeenCalled();
  });

  it("stores a future expire_time", async () => {
    const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const res = await create({ name: "x", expire_time: future });

    expect(res.status).toBe(201);
    expect(keyCreateMock.mock.calls[0][0].data.expireTime).toEqual(new Date(future));
  });

  it("refuses a past expire_time on the read-only route too", async () => {
    const res = await create({ expire_time: "2020-01-01T00:00:00Z" }, createReadOnlyKey);

    expect(res.status).toBe(400);
    expect(keyCreateMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/[projectId]/api-keys/read-only", () => {
  it.each([{}, { scope: "read" }])("creates only read keys for members", async (body) => {
    const res = await create(body, createReadOnlyKey);
    expect(res.status).toBe(201);
    expect(keyCreateMock.mock.calls[0][0].data.scope).toBe("read");
    expect((await res.json()).scope).toBe("read");
  });

  it.each(["ingest", "admin"])(
    "rejects an explicit %s scope before saving a key",
    async (scope) => {
      const res = await create({ scope }, createReadOnlyKey);
      expect(res.status).toBe(400);
      expect(keyCreateMock).not.toHaveBeenCalled();
    },
  );

  it("requires project member access", async () => {
    memberFindUniqueMock.mockResolvedValue({ workspaceId: "ws-1", userId: "u1", role: "VIEWER" });
    const res = await create({}, createReadOnlyKey);
    expect(res.status).toBe(403);
    expect(keyCreateMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/projects/[projectId]/api-keys", () => {
  it("selects and returns each key's scope", async () => {
    const createTime = new Date("2026-12-15T00:00:00Z");
    keyFindManyMock.mockResolvedValue([
      { id: "k1", keyHint: "tr-1", name: "a", scope: "read", createTime },
      { id: "k2", keyHint: "tr-2", name: "b", scope: "ingest", createTime },
      { id: "k3", keyHint: "tr-3", name: "c", scope: "admin", createTime },
    ]);

    const res = await list();

    expect(res.status).toBe(200);
    expect(keyFindManyMock.mock.calls[0][0].select.scope).toBe(true);
    const body = (await res.json()) as { access_keys: { id: string; scope: string }[] };
    expect(body.access_keys.map((k) => [k.id, k.scope])).toEqual([
      ["k1", "read"],
      ["k2", "ingest"],
      ["k3", "admin"],
    ]);
  });

  it("reports an unrecognised stored scope as ingest", async () => {
    keyFindManyMock.mockResolvedValue([
      { id: "k1", keyHint: "tr-1", name: "a", scope: "something-new", createTime: new Date() },
    ]);

    const body = (await (await list()).json()) as { access_keys: { scope: string }[] };

    expect(body.access_keys[0].scope).toBe("ingest");
  });
});
