import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));

const consentFindManyMock = vi.fn();
const clientFindUniqueMock = vi.fn();
const refreshFindFirstMock = vi.fn();
const userFindUniqueMock = vi.fn();
const projectFindUniqueMock = vi.fn();
const memberFindUniqueMock = vi.fn();
vi.mock("@traceroot/core", () => ({
  prisma: {
    oauthConsent: { findMany: (...args: unknown[]) => consentFindManyMock(...args) },
    oauthClient: { findUnique: (...args: unknown[]) => clientFindUniqueMock(...args) },
    oauthRefreshToken: { findFirst: (...args: unknown[]) => refreshFindFirstMock(...args) },
    user: { findUnique: (...args: unknown[]) => userFindUniqueMock(...args) },
    project: { findUnique: (...args: unknown[]) => projectFindUniqueMock(...args) },
    workspaceMember: { findUnique: (...args: unknown[]) => memberFindUniqueMock(...args) },
  },
  PlanType: { FREE: "free" },
}));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

import { POST } from "./route";

const ISSUED_AT = 1_764_000_000;
const BODY = { userId: "u1", projectId: "p1", clientId: "c1", issuedAt: ISSUED_AT };

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

beforeEach(() => {
  for (const m of [
    consentFindManyMock,
    clientFindUniqueMock,
    refreshFindFirstMock,
    userFindUniqueMock,
    projectFindUniqueMock,
    memberFindUniqueMock,
    verifyInternalSecretMock,
  ]) {
    m.mockReset();
  }
  verifyInternalSecretMock.mockReturnValue(true);
  consentFindManyMock.mockResolvedValue([{ scopes: ["mcp:read", "offline_access"] }]);
  clientFindUniqueMock.mockResolvedValue({ disabled: false });
  refreshFindFirstMock.mockResolvedValue({ id: "refresh-1" });
  userFindUniqueMock.mockResolvedValue({ banned: null, banExpires: null });
  projectFindUniqueMock.mockResolvedValue({
    id: "p1",
    workspaceId: "w1",
    workspace: { billingPlan: "pro" },
  });
  memberFindUniqueMock.mockResolvedValue({ role: "MEMBER" });
});

describe("POST /api/internal/oauth-grant-access", () => {
  it("rejects an unauthorized caller before any lookup", async () => {
    verifyInternalSecretMock.mockReturnValue(false);

    const res = await POST(makeRequest(BODY));

    expect(res.status).toBe(401);
    expect(consentFindManyMock).not.toHaveBeenCalled();
  });

  it.each([
    { userId: "u1", projectId: "p1", issuedAt: ISSUED_AT },
    { userId: "u1", clientId: "c1", issuedAt: ISSUED_AT },
    { userId: "u1", projectId: "p1", clientId: "c1" },
    { ...BODY, issuedAt: "1764000000" },
    { ...BODY, issuedAt: 1.5 },
    {},
  ])("returns 400 when a field is missing (%j)", async (body) => {
    const res = await POST(makeRequest(body));
    expect(res.status).toBe(400);
    expect(consentFindManyMock).not.toHaveBeenCalled();
  });

  it("resolves role, workspace, plan and the consented scopes for a live grant", async () => {
    const res = await POST(makeRequest(BODY));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      valid: true,
      hasAccess: true,
      userId: "u1",
      role: "MEMBER",
      workspaceId: "w1",
      billingPlan: "pro",
      projectId: "p1",
      consentScopes: ["mcp:read", "offline_access"],
    });
  });

  it("answers only the scopes every live consent row grants", async () => {
    // Two rows for the same user, client and project: write is granted only
    // when both carry it, so a consent that dropped it cannot be outvoted.
    consentFindManyMock.mockResolvedValue([
      { scopes: ["mcp:read", "mcp:write", "offline_access"] },
      { scopes: ["mcp:read", "offline_access"] },
    ]);

    const body = await (await POST(makeRequest(BODY))).json();

    expect(body.consentScopes).toEqual(["mcp:read", "offline_access"]);
  });

  it("answers the write scope when every live consent row carries it", async () => {
    consentFindManyMock.mockResolvedValue([
      { scopes: ["mcp:read", "mcp:write"] },
      { scopes: ["mcp:write", "mcp:read"] },
    ]);

    const body = await (await POST(makeRequest(BODY))).json();

    expect(body.consentScopes).toEqual(["mcp:read", "mcp:write"]);
  });

  it("looks the consent up by user, client and project, given before the token was issued", async () => {
    await POST(makeRequest(BODY));

    expect(consentFindManyMock).toHaveBeenCalledWith({
      where: {
        userId: "u1",
        clientId: "c1",
        referenceId: "p1",
        // The next whole second: `iat` is rounded down, createdAt is not.
        createdAt: { lte: new Date((ISSUED_AT + 1) * 1000) },
      },
      // The scopes are what the answer is built from.
      select: { scopes: true },
    });
  });

  it("looks the refresh family up by the same user, client, project and age", async () => {
    await POST(makeRequest(BODY));

    expect(refreshFindFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "u1",
          clientId: "c1",
          referenceId: "p1",
          createdAt: { lte: new Date((ISSUED_AT + 1) * 1000) },
        },
      }),
    );
  });

  it("is a 401 once the provider has deleted the token's refresh family", async () => {
    // A revoked refresh token was reused: the provider deleted every refresh
    // row of this user and client, and left the consent.
    refreshFindFirstMock.mockResolvedValue(null);

    const res = await POST(makeRequest(BODY));

    expect(res.status).toBe(401);
    expect(projectFindUniqueMock).not.toHaveBeenCalled();
  });

  it("needs no refresh family for a grant without refresh tokens", async () => {
    consentFindManyMock.mockResolvedValue([{ scopes: ["mcp:read"] }]);
    refreshFindFirstMock.mockResolvedValue(null);

    expect((await POST(makeRequest(BODY))).status).toBe(200);
  });

  it("needs the refresh family when any live consent row includes refresh tokens", async () => {
    consentFindManyMock.mockResolvedValue([
      { scopes: ["mcp:read"] },
      { scopes: ["mcp:read", "offline_access"] },
    ]);
    refreshFindFirstMock.mockResolvedValue(null);

    expect((await POST(makeRequest(BODY))).status).toBe(401);
  });

  it("is a 401 for a token issued before the user connected again", async () => {
    // A Disconnect deleted the consent the token was issued under; the new one
    // is younger than the token, so the lookup finds nothing.
    consentFindManyMock.mockResolvedValue([]);

    const res = await POST(makeRequest(BODY));

    expect(res.status).toBe(401);
  });

  it("is a 401 once the consent is gone (the connection was revoked)", async () => {
    consentFindManyMock.mockResolvedValue([]);

    const res = await POST(makeRequest(BODY));

    expect(res.status).toBe(401);
    expect(projectFindUniqueMock).not.toHaveBeenCalled();
  });

  it("is a 401 for a disabled client", async () => {
    clientFindUniqueMock.mockResolvedValue({ disabled: true });
    expect((await POST(makeRequest(BODY))).status).toBe(401);
  });

  it("is a 401 for an unknown client", async () => {
    clientFindUniqueMock.mockResolvedValue(null);
    expect((await POST(makeRequest(BODY))).status).toBe(401);
  });

  it("is a 403 when the project is gone", async () => {
    projectFindUniqueMock.mockResolvedValue(null);
    expect((await POST(makeRequest(BODY))).status).toBe(403);
  });

  it("is a 403 when the user no longer belongs to the project's workspace", async () => {
    memberFindUniqueMock.mockResolvedValue(null);
    expect((await POST(makeRequest(BODY))).status).toBe(403);
  });

  it.each([
    ["banned", { banned: true, banExpires: null }],
    ["banned until later", { banned: true, banExpires: new Date(Date.now() + 60_000) }],
    ["gone", null],
  ])("is a 401 when the user is %s", async (_name, user) => {
    userFindUniqueMock.mockResolvedValue(user);

    const res = await POST(makeRequest(BODY));

    expect(res.status).toBe(401);
  });

  it("serves a user whose ban has expired", async () => {
    userFindUniqueMock.mockResolvedValue({ banned: true, banExpires: new Date(Date.now() - 1) });

    const res = await POST(makeRequest(BODY));

    expect(res.status).toBe(200);
  });
});
