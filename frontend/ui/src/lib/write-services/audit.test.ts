import { describe, it, expect, vi } from "vitest";

import { auditProvenance, writeAudit } from "./audit";

describe("writeAudit", () => {
  it("writes one auditLog row with the entry fields and never throws to the caller", async () => {
    const create = vi.fn().mockResolvedValue({});
    await writeAudit({ auditLog: { create } } as never, {
      actorUserId: "u1",
      operation: "create_detector",
      resourceType: "detector",
      resourceId: "d1",
      projectId: "p1",
      summary: { name: "latency" },
      transport: "public-api",
    });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorUserId: "u1",
        operation: "create_detector",
        resourceId: "d1",
        transport: "public-api",
        agentSessionId: null,
        workspaceId: null,
      }),
    });
  });

  it("records the OAuth client of an mcp write", async () => {
    const create = vi.fn().mockResolvedValue({});
    await writeAudit({ auditLog: { create } } as never, {
      actorUserId: "u1",
      operation: "create_widget",
      resourceType: "widget",
      resourceId: "wg1",
      projectId: "p1",
      summary: {},
      transport: "mcp",
      oauthClientId: "client-1",
    });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ transport: "mcp", oauthClientId: "client-1" }),
    });
  });

  it("leaves the client column out of a row from any other transport", async () => {
    const create = vi.fn().mockResolvedValue({});
    await writeAudit({ auditLog: { create } } as never, {
      actorUserId: "u1",
      operation: "create_detector",
      resourceType: "detector",
      resourceId: "d1",
      summary: {},
      transport: "public-api",
      oauthClientId: "client-1",
    });
    expect(create.mock.calls[0][0].data).not.toHaveProperty("oauthClientId");
  });

  it("swallows a database error (audit must not fail the write)", async () => {
    const create = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(
      writeAudit({ auditLog: { create } } as never, {
        actorUserId: "u1",
        operation: "create_workspace",
        resourceType: "workspace",
        resourceId: "w1",
        summary: {},
        transport: "agent",
        agentSessionId: "as-1",
      }),
    ).resolves.toBeUndefined();
  });
});

describe("auditProvenance", () => {
  it("maps a write's provenance onto the row's columns", () => {
    expect(auditProvenance({ transport: "public-api" })).toEqual({
      transport: "public-api",
      agentSessionId: null,
    });
    expect(auditProvenance({ transport: "agent", agentSessionId: "as1" })).toEqual({
      transport: "agent",
      agentSessionId: "as1",
    });
    expect(auditProvenance({ transport: "mcp", oauthClientId: "client-1" })).toEqual({
      transport: "mcp",
      agentSessionId: null,
      oauthClientId: "client-1",
    });
  });
});
