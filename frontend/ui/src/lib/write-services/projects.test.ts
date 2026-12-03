import { describe, it, expect, vi, beforeEach } from "vitest";

// The transaction client and the root client carry separate auditLog mocks so
// the tests can tell which one the audit row was written through.
const { tx, root } = vi.hoisted(() => ({
  tx: {
    workspaceMember: { findUnique: vi.fn(), findFirst: vi.fn() },
    project: { findFirst: vi.fn(), create: vi.fn() },
    dashboard: { create: vi.fn() },
    auditLog: { create: vi.fn() },
  },
  root: { project: { findFirst: vi.fn() }, auditLog: { create: vi.fn() } },
}));
vi.mock("@traceroot/core", () => {
  const ROLE_ORDER = ["VIEWER", "MEMBER", "ADMIN"];
  return {
    prisma: {
      $transaction: (fn: (t: unknown) => unknown) => fn(tx),
      project: root.project,
      auditLog: root.auditLog,
    },
    Role: { VIEWER: "VIEWER", MEMBER: "MEMBER", ADMIN: "ADMIN" },
    hasMinRole: (userRole: string, minRole: string) =>
      ROLE_ORDER.indexOf(userRole) >= ROLE_ORDER.indexOf(minRole),
    // Imported by the update service that shares this module.
    DEFAULT_ALERT_WINDOW: "10m",
    isAlertWindow: (value: string) => ["10m", "30m", "1h"].includes(value),
  };
});
import { createProject } from "./projects";

beforeEach(() => {
  tx.workspaceMember.findUnique.mockReset();
  tx.workspaceMember.findFirst
    .mockReset()
    .mockResolvedValue({ id: "m1", user: { email: "creator@example.com" } });
  tx.project.findFirst.mockReset();
  tx.project.create.mockReset();
  tx.dashboard.create.mockReset();
  tx.dashboard.create.mockResolvedValue({});
  tx.auditLog.create.mockReset();
  tx.auditLog.create.mockResolvedValue({});
  root.project.findFirst.mockReset();
  root.auditLog.create.mockReset();
  root.auditLog.create.mockResolvedValue({});
});

/** A duck-typed Prisma unique-violation, as the P2002 handlers match it. */
const p2002 = () => Object.assign(new Error("Unique constraint failed"), { code: "P2002" });

describe("createProject", () => {
  it("returns the raced project as created=false when the insert loses the unique race", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.project.findFirst.mockResolvedValue(null);
    tx.project.create.mockRejectedValue(p2002());
    root.project.findFirst.mockResolvedValue({
      id: "p9",
      name: "Checkout",
      workspaceId: "w1",
    });
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: true,
      created: false,
      data: { id: "p9", name: "Checkout", workspaceId: "w1" },
    });
    expect(root.project.findFirst).toHaveBeenCalledWith({
      where: { workspaceId: "w1", name: "Checkout", deleteTime: null },
      select: { id: true, name: true, workspaceId: true },
    });
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("rethrows a P2002 whose winner vanished before the re-read", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.project.findFirst.mockResolvedValue(null);
    tx.project.create.mockRejectedValue(p2002());
    root.project.findFirst.mockResolvedValue(null);
    await expect(
      createProject({
        actorUserId: "u1",
        workspaceId: "w1",
        name: "Checkout",
        provenance: { transport: "public-api" },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("propagates non-P2002 transaction failures without a re-read", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.project.findFirst.mockResolvedValue(null);
    tx.project.create.mockRejectedValue(new Error("connection lost"));
    await expect(
      createProject({
        actorUserId: "u1",
        workspaceId: "w1",
        name: "Checkout",
        provenance: { transport: "public-api" },
      }),
    ).rejects.toThrow("connection lost");
    expect(root.project.findFirst).not.toHaveBeenCalled();
  });

  it("creates the project and audits, created=true", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.project.findFirst.mockResolvedValue(null);
    tx.project.create.mockResolvedValue({
      id: "p1",
      name: "Checkout",
      workspaceId: "w1",
    });
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      traceTtlDays: 30,
      provenance: { transport: "agent", agentSessionId: "as1" },
    });
    expect(r).toEqual({
      ok: true,
      created: true,
      data: { id: "p1", name: "Checkout", workspaceId: "w1" },
    });
    expect(tx.project.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: "w1",
        name: "Checkout",
        traceTtlDays: 30,
        alertConfig: {
          create: { autoRecipientMemberId: "m1", autoRecipientEmail: "creator@example.com" },
        },
      }),
    });
    expect(root.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorUserId: "u1",
        operation: "create_project",
        resourceType: "project",
        resourceId: "p1",
        workspaceId: "w1",
        projectId: "p1",
        summary: { name: "Checkout", defaultDashboard: true },
        transport: "agent",
        agentSessionId: "as1",
      }),
    });
  });

  it("creates a project without a default recipient for an AgentID-only creator", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.workspaceMember.findFirst.mockResolvedValue(null);
    tx.project.create.mockResolvedValue({ id: "p1", name: "Checkout", workspaceId: "w1" });
    const result = await createProject({
      actorUserId: "agent-user",
      workspaceId: "w1",
      name: "Checkout",
      provenance: { transport: "public-api" },
    });
    expect(result).toMatchObject({ ok: true, created: true });
    expect(tx.workspaceMember.findFirst).toHaveBeenCalledWith({
      where: {
        workspaceId: "w1",
        userId: "agent-user",
        user: {
          OR: [
            { accounts: { none: {} } },
            { accounts: { some: { providerId: { not: "agentid" } } } },
          ],
        },
      },
      select: { id: true, user: { select: { email: true } } },
    });
    expect(tx.project.create.mock.calls[0][0].data.alertConfig).toBeUndefined();
  });

  it("seeds the Default dashboard inside the transaction on create", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.project.findFirst.mockResolvedValue(null);
    tx.project.create.mockResolvedValue({
      id: "p1",
      name: "Checkout",
      workspaceId: "w1",
    });
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: true,
      created: true,
      data: { id: "p1", name: "Checkout", workspaceId: "w1" },
    });
    expect(tx.dashboard.create).toHaveBeenCalledTimes(1);
    expect(tx.dashboard.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: "default_p1",
        projectId: "p1",
        name: "Default",
        isDefault: true,
        createdBy: "u1",
        widgets: { create: expect.any(Array) },
      }),
    });
  });

  it("stores null traceTtlDays when omitted", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "ADMIN" });
    tx.project.findFirst.mockResolvedValue(null);
    tx.project.create.mockResolvedValue({
      id: "p2",
      name: "Checkout",
      workspaceId: "w1",
    });
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: true,
      created: true,
      data: { id: "p2", name: "Checkout", workspaceId: "w1" },
    });
    expect(tx.project.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ traceTtlDays: null }),
    });
  });

  it("returns the existing live project by name, created=false, no create, no audit", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.project.findFirst.mockResolvedValue({
      id: "p0",
      name: "Checkout",
      workspaceId: "w1",
    });
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: true,
      created: false,
      data: { id: "p0", name: "Checkout", workspaceId: "w1" },
    });
    expect(tx.project.findFirst).toHaveBeenCalledWith({
      where: { workspaceId: "w1", name: "Checkout", deleteTime: null },
      select: { id: true, name: true, workspaceId: true },
    });
    expect(tx.project.create).not.toHaveBeenCalled();
    expect(tx.dashboard.create).not.toHaveBeenCalled();
    expect(tx.workspaceMember.findFirst).not.toHaveBeenCalled();
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("leaves the stored traceTtlDays untouched when an idempotent hit passes a different one", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.project.findFirst.mockResolvedValue({
      id: "p0",
      name: "Checkout",
      workspaceId: "w1",
    });
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      traceTtlDays: 7,
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: true,
      created: false,
      data: { id: "p0", name: "Checkout", workspaceId: "w1" },
    });
    expect(tx.project.create).not.toHaveBeenCalled();
    expect(root.auditLog.create).not.toHaveBeenCalled();
  });

  it("audits through the root client, not the transaction, so a failed audit cannot roll the project back", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.project.findFirst.mockResolvedValue(null);
    tx.project.create.mockResolvedValue({
      id: "p1",
      name: "Checkout",
      workspaceId: "w1",
    });
    root.auditLog.create.mockRejectedValue(new Error("audit store down"));
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: true,
      created: true,
      data: { id: "p1", name: "Checkout", workspaceId: "w1" },
    });
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(root.auditLog.create).toHaveBeenCalled();
  });

  it("rejects a non-member with 403", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue(null);
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: false,
      status: 403,
      error: "Not a member of this workspace",
    });
    expect(tx.project.create).not.toHaveBeenCalled();
  });

  it("rejects a VIEWER with 403", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "VIEWER" });
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: false,
      status: 403,
      error: "Requires MEMBER role or higher",
    });
    expect(tx.project.create).not.toHaveBeenCalled();
  });

  it("rejects an empty name with 400", async () => {
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "  ",
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: false,
      status: 400,
      error: "name must be a non-empty string (max 100 chars)",
    });
  });

  it("rejects a 101-char name with 400", async () => {
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "a".repeat(101),
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: false,
      status: 400,
      error: "name must be a non-empty string (max 100 chars)",
    });
  });

  it("accepts a name of exactly 100 chars", async () => {
    const name = "a".repeat(100);
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.project.findFirst.mockResolvedValue(null);
    tx.project.create.mockResolvedValue({ id: "p3", name, workspaceId: "w1" });
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name,
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: true,
      created: true,
      data: { id: "p3", name, workspaceId: "w1" },
    });
  });

  it.each([0, 366, 1.5])("rejects traceTtlDays=%s with 400", async (ttl) => {
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      traceTtlDays: ttl,
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: false,
      status: 400,
      error: "traceTtlDays must be an integer between 1 and 365",
    });
  });

  it.each([1, 365])("accepts boundary traceTtlDays=%s", async (ttl) => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    tx.project.findFirst.mockResolvedValue(null);
    tx.project.create.mockResolvedValue({
      id: "p4",
      name: "Checkout",
      workspaceId: "w1",
    });
    const r = await createProject({
      actorUserId: "u1",
      workspaceId: "w1",
      name: "Checkout",
      traceTtlDays: ttl,
      provenance: { transport: "public-api" },
    });
    expect(r).toEqual({
      ok: true,
      created: true,
      data: { id: "p4", name: "Checkout", workspaceId: "w1" },
    });
    expect(tx.project.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ traceTtlDays: ttl }),
    });
  });
});
