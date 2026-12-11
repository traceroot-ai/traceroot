import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
import path from "path";
import { pathToFileURL } from "url";
import { z } from "zod";

const updateProjectSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  trace_ttl_days: z.number().int().min(1).max(365).nullable().optional(),
  rca_model: z.string().min(1).max(200).nullable().optional(),
  rca_provider: z.string().min(1).max(200).nullable().optional(),
  rca_source: z.string().min(1).max(200).nullable().optional(),
  alert_emails: z.array(z.string().email().max(254)).max(50).optional(),
});

const mockRequireAuth = vi.fn();
const mockRequireWorkspaceMembership = vi.fn();
const mockFindFirst = vi.fn();
const mockProjectUpdate = vi.fn();
const mockTxProjectCreate = vi.fn();
const mockTxDashboardCreate = vi.fn();
const mockTransaction = vi.fn();

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...a: any[]) => mockRequireAuth(...a),
  requireWorkspaceMembership: (...a: any[]) => mockRequireWorkspaceMembership(...a),
  errorResponse: (msg: string, s: number) =>
    new Response(JSON.stringify({ error: msg }), { status: s }),
  successResponse: (d: any) => new Response(JSON.stringify(d), { status: 200 }),
}));

vi.mock("@traceroot/core", async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>);
  return {
    ...actual,
    prisma: {
      project: {
        findFirst: (...a: any[]) => mockFindFirst(...a),
        update: (...a: any[]) => mockProjectUpdate(...a),
      },
      // The update route delegates to the write service, which reads,
      // checks the ADMIN membership and writes inside the transaction.
      $transaction: (fn: (t: unknown) => unknown) => {
        mockTransaction();
        return fn({
          project: {
            create: (...a: any[]) => mockTxProjectCreate(...a),
            findUnique: (...a: unknown[]) => mockFindFirst(...a),
            update: (...a: unknown[]) => mockProjectUpdate(...a),
          },
          dashboard: { create: (...a: any[]) => mockTxDashboardCreate(...a) },
          workspaceMember: {
            findUnique: async () => ({ role: "ADMIN" }),
            findFirst: async () => ({ id: "m1", user: { email: "creator@example.com" } }),
          },
        });
      },
      auditLog: { create: async () => ({}) },
    },
    Role: { ADMIN: "ADMIN", MEMBER: "MEMBER" },
  };
});

const project = {
  id: "p1",
  workspaceId: "ws1",
  deleteTime: null,
  name: "test",
  traceTtlDays: 30,
  rcaModel: "gpt-5.3",
  rcaProvider: "my-openai",
  rcaSource: "byok",
  alertConfig: { emailAddresses: [] },
  accessKeys: [],
  createTime: new Date(),
  updateTime: new Date(),
};

const routePath = path.join(__dirname, "..", "[projectId]", "route.ts");

describe("Workspace project route", () => {
  it("schema accepts rca_provider and rca_source", () => {
    const r = updateProjectSchema.safeParse({ rca_provider: "anthropic", rca_source: "system" });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.rca_provider).toBe("anthropic");
      expect(r.data.rca_source).toBe("system");
    }
  });

  it("GET response includes rca_provider and rca_source", async () => {
    mockRequireAuth.mockResolvedValue({ user: { id: "u1" }, error: null });
    mockRequireWorkspaceMembership.mockResolvedValue({ error: null });
    mockFindFirst.mockResolvedValue(project);

    const mod = await import(pathToFileURL(routePath).href);
    const res = await mod.GET(new Request("http://localhost/"), {
      params: Promise.resolve({ workspaceId: "ws1", projectId: "p1" }),
    });
    const body = await res.json();
    expect(body.rca_provider).toBe("my-openai");
    expect(body.rca_source).toBe("byok");
  });

  it("PATCH updates rca_provider and rca_source", async () => {
    mockRequireAuth.mockResolvedValue({ user: { id: "u1" }, error: null });
    mockRequireWorkspaceMembership.mockResolvedValue({ error: null });
    mockFindFirst.mockResolvedValue({ ...project });
    mockProjectUpdate.mockResolvedValue({ ...project });

    const mod = await import(pathToFileURL(routePath).href);
    const res = await mod.PATCH(
      new Request("http://localhost/", {
        method: "PATCH",
        body: JSON.stringify({ rca_provider: "anthropic", rca_source: "system" }),
      }),
      { params: Promise.resolve({ workspaceId: "ws1", projectId: "p1" }) },
    );
    const body = await res.json();
    expect(body.rca_provider).toBe("my-openai");
    expect(body.rca_source).toBe("byok");
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ rcaProvider: "anthropic", rcaSource: "system" }),
      }),
    );
  });
});

const createRoutePath = path.join(__dirname, "..", "route.ts");

describe("Workspace projects create route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireAuth.mockResolvedValue({ user: { id: "u1" }, error: null });
    mockRequireWorkspaceMembership.mockResolvedValue({ error: null });
  });

  const post = async (body: unknown) => {
    const mod = await import(pathToFileURL(createRoutePath).href);
    return mod.POST(
      new Request("http://localhost/", { method: "POST", body: JSON.stringify(body) }),
      { params: Promise.resolve({ workspaceId: "ws1" }) },
    );
  };

  it("creates the project and seeds the Default dashboard in the same transaction", async () => {
    mockTxProjectCreate.mockImplementation(({ data }: any) =>
      Promise.resolve({ ...data, createTime: new Date() }),
    );
    mockTxDashboardCreate.mockResolvedValue({});

    const res = await post({ name: "Checkout" });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.name).toBe("Checkout");

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockTxDashboardCreate).toHaveBeenCalledTimes(1);
    const { data } = mockTxDashboardCreate.mock.calls[0][0];
    expect(data).toEqual(
      expect.objectContaining({
        id: `default_${body.id}`,
        projectId: body.id,
        name: "Default",
        isDefault: true,
        createdBy: "u1",
        widgets: { create: expect.any(Array) },
      }),
    );
  });

  it("returns 409 on a duplicate name and seeds nothing", async () => {
    // The live-name unique index is the only race-free duplicate check: the
    // create itself fails, and the transaction rolls back before any seed.
    mockTxProjectCreate.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );

    const res = await post({ name: "Checkout" });
    expect(res.status).toBe(409);
    expect(mockTxDashboardCreate).not.toHaveBeenCalled();
  });
});
