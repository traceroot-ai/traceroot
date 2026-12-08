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
vi.mock("@traceroot/core", () => ({
  prisma: {
    oauthConsent: { findMany: (...args: unknown[]) => consentFindMany(...args) },
    oauthRefreshToken: { findMany: (...args: unknown[]) => refreshFindMany(...args) },
    project: { findMany: (...args: unknown[]) => projectFindMany(...args) },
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
  projectFindMany.mockResolvedValue([{ id: "p1", name: "Checkout agent" }]);
  refreshFindMany.mockResolvedValue([]);
});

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
});
