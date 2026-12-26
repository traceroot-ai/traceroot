import { beforeEach, describe, expect, it, vi } from "vitest";

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));

const consentFindMany = vi.fn();
const projectFindMany = vi.fn();
const refreshFindMany = vi.fn();
const memberFindMany = vi.fn();
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: {
    oauthConsent: { findMany: (...args: unknown[]) => consentFindMany(...args) },
    oauthRefreshToken: { findMany: (...args: unknown[]) => refreshFindMany(...args) },
    project: { findMany: (...args: unknown[]) => projectFindMany(...args) },
    workspaceMember: { findMany: (...args: unknown[]) => memberFindMany(...args) },
  },
}));

const requireAuthMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}));

import { GET } from "./route";

const createdAt = new Date("2026-11-01T00:00:00Z");

beforeEach(() => {
  vi.clearAllMocks();
  requireAuthMock.mockResolvedValue({ user: { id: "u1" } });
  projectFindMany.mockResolvedValue([{ id: "p1", name: "Checkout agent", workspaceId: "w1" }]);
  refreshFindMany.mockResolvedValue([]);
  memberFindMany.mockResolvedValue([{ workspaceId: "w1", role: "MEMBER" }]);
});

type Listed = { connections: { id: string; canWrite: boolean }[] };

async function list(): Promise<Listed> {
  const response = await (GET as unknown as () => Promise<{ json: () => Promise<unknown> }>)();
  return (await response.json()) as Listed;
}

describe("GET /api/oauth/connections", () => {
  it("says which connected assistants a host vouches for", async () => {
    consentFindMany.mockResolvedValue([
      {
        id: "c1",
        referenceId: "p1",
        scopes: ["mcp:read"],
        createdAt,
        client: {
          name: "Claude",
          clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
          clientDiscoveryId: "cimd",
          redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
        },
      },
      {
        id: "c2",
        referenceId: "p1",
        scopes: ["mcp:read"],
        createdAt,
        client: {
          name: null,
          clientId: "dtqJdvfoQNLbmpKFgRIOYloKUtNuLAKd",
          clientDiscoveryId: null,
          redirectUris: ["https://assistant.example.com/callback"],
        },
      },
    ]);

    const response = await (GET as unknown as () => Promise<{ json: () => Promise<unknown> }>)();
    const { connections } = (await response.json()) as {
      connections: { id: string; clientName: string; verifiedHost: string | null }[];
    };

    expect(
      connections.map(({ id, clientName, verifiedHost }) => ({ id, clientName, verifiedHost })),
    ).toEqual([
      { id: "c1", clientName: "Claude", verifiedHost: "claude.ai" },
      { id: "c2", clientName: "assistant.example.com", verifiedHost: null },
    ]);
    expect(consentFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "u1" } }),
    );
  });

  it("leaves out a connection whose refresh tokens were revoked, as the grant check refuses it", async () => {
    const consent = (id: string, clientId: string, scopes: string[]) => ({
      id,
      referenceId: "p1",
      scopes,
      createdAt,
      client: { name: id, clientId, clientDiscoveryId: null, redirectUris: [] },
    });
    consentFindMany.mockResolvedValue([
      consent("live", "client-live", ["mcp:read", "offline_access"]),
      consent("revoked", "client-revoked", ["mcp:read", "offline_access"]),
      consent("no-refresh", "client-plain", ["mcp:read"]),
    ]);
    refreshFindMany.mockResolvedValue([{ clientId: "client-live", referenceId: "p1" }]);

    const res = await (GET as unknown as () => Promise<{ json: () => Promise<unknown> }>)();
    const { connections } = (await res.json()) as { connections: { id: string }[] };

    expect(connections.map((c) => c.id)).toEqual(["live", "no-refresh"]);
    expect(refreshFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "u1" } }),
    );
  });

  describe("whether a connection can make changes", () => {
    const consent = (id: string, scopes: string[], referenceId = "p1", clientId = id) => ({
      id,
      referenceId,
      scopes,
      createdAt,
      client: { name: id, clientId, clientDiscoveryId: null, redirectUris: [] },
    });

    beforeEach(() => {
      projectFindMany.mockResolvedValue([
        { id: "p1", name: "Checkout agent", workspaceId: "w1" },
        { id: "p2", name: "Billing", workspaceId: "w2" },
      ]);
      memberFindMany.mockResolvedValue([
        { workspaceId: "w1", role: "MEMBER" },
        { workspaceId: "w2", role: "VIEWER" },
      ]);
    });

    it("needs mcp:write on the consent and the user's role MEMBER or higher in its project", async () => {
      consentFindMany.mockResolvedValue([
        consent("write", ["mcp:read", "mcp:write"]),
        consent("read", ["mcp:read"]),
        consent("viewer", ["mcp:read", "mcp:write"], "p2"),
        consent("deleted-project", ["mcp:read", "mcp:write"], "p-gone"),
      ]);
      memberFindMany.mockResolvedValue([
        { workspaceId: "w1", role: "ADMIN" },
        { workspaceId: "w2", role: "VIEWER" },
      ]);

      const { connections } = await list();

      expect(connections.map(({ id, canWrite }) => ({ id, canWrite }))).toEqual([
        { id: "write", canWrite: true },
        { id: "read", canWrite: false },
        { id: "viewer", canWrite: false },
        { id: "deleted-project", canWrite: false },
      ]);
      // The mock answers whatever is asked, so the selection is pinned here.
      expect(memberFindMany).toHaveBeenCalledWith({
        where: { userId: "u1", workspaceId: { in: ["w1", "w2"] } },
        select: { workspaceId: true, role: true },
      });
    });

    it("is read-only for every consent of an assistant and project when one lacks mcp:write", async () => {
      consentFindMany.mockResolvedValue([
        consent("a", ["mcp:read", "mcp:write"], "p1", "same-client"),
        consent("b", ["mcp:read"], "p1", "same-client"),
      ]);

      const { connections } = await list();

      expect(connections.map(({ id, canWrite }) => ({ id, canWrite }))).toEqual([
        { id: "a", canWrite: false },
        { id: "b", canWrite: false },
      ]);
    });
  });
});
