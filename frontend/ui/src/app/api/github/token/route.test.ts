import { describe, it, expect, vi, beforeEach } from "vitest";

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

vi.mock("@/env", () => ({
  env: {
    GITHUB_APP_ID: "123456",
    GITHUB_APP_PRIVATE_KEY: "fake-key",
    INTERNAL_API_SECRET: "test-secret",
  },
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: vi.fn((data, init) => ({
      status: init?.status ?? 200,
      json: async () => data,
    })),
  },
}));

const findManyMock = vi.fn();
vi.mock("@traceroot/core", () => ({
  Role: { VIEWER: "VIEWER", MEMBER: "MEMBER", ADMIN: "ADMIN" },
  prisma: {
    gitHubInstallation: {
      findMany: (...args: unknown[]) => findManyMock(...args),
    },
  },
}));

const requireAuthMock = vi.fn();
const requireMembershipMock = vi.fn();
const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
  requireWorkspaceMembership: (...args: unknown[]) => requireMembershipMock(...args),
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

const getInstallationTokenMock = vi.fn();
const { GitHubApiError } = vi.hoisted(() => ({
  GitHubApiError: class GitHubApiError extends Error {
    constructor(
      readonly status: number,
      readonly githubMessage: string | null,
    ) {
      super(`GitHub API error: ${status}`);
    }
  },
}));
vi.mock("@traceroot/github", () => ({
  getInstallationToken: (...args: unknown[]) => getInstallationTokenMock(...args),
  GitHubApiError,
}));

import { GET } from "./route";

interface RequestInit {
  workspaceIdHeader?: string | null;
  internalSecret?: boolean;
  workspaceIdQuery?: string | null;
  repo?: string | null;
  repoId?: string | null;
  access?: string | null;
}

function makeRequest({
  workspaceIdHeader = null,
  internalSecret = false,
  workspaceIdQuery = null,
  repo = null,
  repoId = null,
  access = null,
}: RequestInit = {}) {
  const headers: Record<string, string> = {};
  if (workspaceIdHeader) headers["x-workspace-id"] = workspaceIdHeader;
  if (internalSecret) headers["X-Internal-Secret"] = "test-secret";

  const params = new URLSearchParams();
  if (workspaceIdQuery) params.set("workspaceId", workspaceIdQuery);
  if (repo) params.set("repo", repo);
  if (repoId) params.set("repo_id", repoId);
  if (access) params.set("access", access);

  return {
    headers: { get: (k: string) => headers[k] ?? null },
    nextUrl: { searchParams: params },
  } as unknown as Parameters<typeof GET>[0];
}

beforeEach(() => {
  vi.unstubAllEnvs();
  findManyMock.mockReset();
  requireAuthMock.mockReset();
  requireMembershipMock.mockReset();
  verifyInternalSecretMock.mockReset();
  getInstallationTokenMock.mockReset();
  getInstallationTokenMock.mockResolvedValue({
    token: "ghs_x",
    expires_at: "2030-01-01T00:00:00Z",
  });
});

describe("GET /api/github/token", () => {
  describe("auth", () => {
    it.each(["VIEWER", "MEMBER"])("refuses a demo %s before token issuance", async (role) => {
      vi.stubEnv("DEMO_WORKSPACE_ID", "ws_demo");
      requireAuthMock.mockResolvedValue({ user: { id: "u1" } });
      requireMembershipMock.mockResolvedValue({ membership: { role } });
      expect((await GET(makeRequest({ workspaceIdQuery: "ws_demo" }))).status).toBe(403);
      expect(findManyMock).not.toHaveBeenCalled();
      expect(getInstallationTokenMock).not.toHaveBeenCalled();
    });
    it("uses internal path when x-workspace-id header + valid secret", async () => {
      verifyInternalSecretMock.mockReturnValue(true);
      findManyMock.mockResolvedValue([{ installationId: "1", accountLogin: "acme" }]);
      const res = await GET(makeRequest({ workspaceIdHeader: "ws_1", internalSecret: true }));
      expect(res.status).toBe(200);
      expect(requireAuthMock).not.toHaveBeenCalled();
      expect(findManyMock).toHaveBeenCalledWith({ where: { workspaceId: "ws_1" } });
    });

    it("falls through to session auth when internal secret is missing/invalid", async () => {
      verifyInternalSecretMock.mockReturnValue(false);
      requireAuthMock.mockResolvedValue({ user: { id: "u_1" } });
      requireMembershipMock.mockResolvedValue({ membership: { workspaceId: "ws_1" } });
      findManyMock.mockResolvedValue([{ installationId: "1", accountLogin: "acme" }]);
      const res = await GET(makeRequest({ workspaceIdHeader: "ws_1", workspaceIdQuery: "ws_1" }));
      expect(res.status).toBe(200);
      expect(requireAuthMock).toHaveBeenCalled();
    });

    it("session path returns 401 when not authenticated", async () => {
      requireAuthMock.mockResolvedValue({
        error: { status: 401, json: async () => ({ error: "Unauthorized" }) },
      });
      const res = await GET(makeRequest({ workspaceIdQuery: "ws_1" }));
      expect(res.status).toBe(401);
    });

    it("session path returns 400 without workspaceId query", async () => {
      requireAuthMock.mockResolvedValue({ user: { id: "u_1" } });
      const res = await GET(makeRequest({}));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "workspaceId required" });
    });

    it("session path returns 403 when user is not a member", async () => {
      requireAuthMock.mockResolvedValue({ user: { id: "u_1" } });
      requireMembershipMock.mockResolvedValue({
        error: { status: 403, json: async () => ({ error: "Not a member of this workspace" }) },
      });
      const res = await GET(makeRequest({ workspaceIdQuery: "ws_1" }));
      expect(res.status).toBe(403);
    });

    it("session path requires the MEMBER role, so a viewer cannot mint a token", async () => {
      requireAuthMock.mockResolvedValue({ user: { id: "u_1" } });
      requireMembershipMock.mockResolvedValue({
        error: { status: 403, json: async () => ({ error: "Requires MEMBER role or higher" }) },
      });
      const res = await GET(makeRequest({ workspaceIdQuery: "ws_1" }));
      expect(res.status).toBe(403);
      expect(requireMembershipMock).toHaveBeenCalledWith("u_1", "ws_1", "MEMBER");
      expect(getInstallationTokenMock).not.toHaveBeenCalled();
    });
  });

  describe("installation lookup", () => {
    beforeEach(() => {
      verifyInternalSecretMock.mockReturnValue(true);
    });

    it("returns 404 when workspace has no installations", async () => {
      findManyMock.mockResolvedValue([]);
      const res = await GET(makeRequest({ workspaceIdHeader: "ws_1", internalSecret: true }));
      expect(res.status).toBe(404);
    });

    it("returns the only installation when no repo is specified", async () => {
      findManyMock.mockResolvedValue([{ installationId: "1", accountLogin: "acme" }]);
      const res = await GET(makeRequest({ workspaceIdHeader: "ws_1", internalSecret: true }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.installation_id).toBe("1");
      expect(body.github_username).toBe("acme");
      expect(body.token).toBe("ghs_x");
    });

    it("matches installation by repo owner when multiple installs exist", async () => {
      findManyMock.mockResolvedValue([
        { installationId: "1", accountLogin: "acme" },
        { installationId: "2", accountLogin: "acme-labs" },
        { installationId: "3", accountLogin: "personal" },
      ]);
      const res = await GET(
        makeRequest({
          workspaceIdHeader: "ws_1",
          internalSecret: true,
          repo: "acme-labs/api",
        }),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.installation_id).toBe("2");
      expect(body.github_username).toBe("acme-labs");
    });

    it("matches case-insensitively on owner", async () => {
      findManyMock.mockResolvedValue([{ installationId: "1", accountLogin: "Acme" }]);
      const res = await GET(
        makeRequest({ workspaceIdHeader: "ws_1", internalSecret: true, repo: "ACME/api" }),
      );
      expect(res.status).toBe(200);
      expect((await res.json()).installation_id).toBe("1");
    });

    it("returns 404 when repo owner doesn't match any installation", async () => {
      findManyMock.mockResolvedValue([
        { installationId: "1", accountLogin: "acme" },
        { installationId: "2", accountLogin: "other" },
      ]);
      const res = await GET(
        makeRequest({
          workspaceIdHeader: "ws_1",
          internalSecret: true,
          repo: "stranger/api",
        }),
      );
      expect(res.status).toBe(404);
    });
  });

  it("returns 500 when installation token minting fails", async () => {
    verifyInternalSecretMock.mockReturnValue(true);
    findManyMock.mockResolvedValue([{ installationId: "1", accountLogin: "acme" }]);
    getInstallationTokenMock.mockRejectedValue(new Error("github 500"));
    const res = await GET(makeRequest({ workspaceIdHeader: "ws_1", internalSecret: true }));
    expect(res.status).toBe(500);
  });
});

describe("GET /api/github/token scoping", () => {
  const READ_ONLY = { contents: "read", pull_requests: "read", metadata: "read" };

  beforeEach(() => {
    findManyMock.mockResolvedValue([{ installationId: "1", accountLogin: "acme" }]);
  });

  it("limits an agent token to read access on the requested repository", async () => {
    verifyInternalSecretMock.mockReturnValue(true);
    const res = await GET(
      makeRequest({ workspaceIdHeader: "ws_1", internalSecret: true, repo: "acme/api" }),
    );
    expect(res.status).toBe(200);
    expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", {
      permissions: READ_ONLY,
      repositories: ["api"],
    });
  });

  it("keeps an agent token read-only when no repository is named", async () => {
    verifyInternalSecretMock.mockReturnValue(true);
    await GET(makeRequest({ workspaceIdHeader: "ws_1", internalSecret: true }));
    expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", {
      permissions: READ_ONLY,
    });
  });

  it("rejects a malformed repository name before minting", async () => {
    verifyInternalSecretMock.mockReturnValue(true);
    const res = await GET(
      makeRequest({ workspaceIdHeader: "ws_1", internalSecret: true, repo: "acme/a b" }),
    );
    expect(res.status).toBe(400);
    expect(getInstallationTokenMock).not.toHaveBeenCalled();
  });

  it("does not scope a token minted for a signed-in member", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    requireAuthMock.mockResolvedValue({ user: { id: "u_1" } });
    requireMembershipMock.mockResolvedValue({ membership: { role: "MEMBER" } });
    await GET(makeRequest({ workspaceIdQuery: "ws_1" }));
    expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", undefined);
  });
});

describe("GET /api/github/token for a repair", () => {
  const agent = { workspaceIdHeader: "ws_1", internalSecret: true };

  beforeEach(() => {
    findManyMock.mockResolvedValue([{ installationId: "1", accountLogin: "acme" }]);
    verifyInternalSecretMock.mockReturnValue(true);
  });

  it("adds Actions read, drops pull requests and keeps the one repository", async () => {
    const res = await GET(makeRequest({ ...agent, repo: "acme/api", access: "repair" }));
    expect(res.status).toBe(200);
    expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", {
      permissions: { contents: "read", metadata: "read", actions: "read" },
      repositories: ["api"],
    });
  });

  it("refuses a repair token that names no repository", async () => {
    const res = await GET(makeRequest({ ...agent, access: "repair" }));
    expect(res.status).toBe(400);
    expect(getInstallationTokenMock).not.toHaveBeenCalled();
  });

  it("ignores the repair access on the signed-in path", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    requireAuthMock.mockResolvedValue({ user: { id: "u_1" } });
    requireMembershipMock.mockResolvedValue({ membership: { role: "MEMBER" } });
    await GET(makeRequest({ workspaceIdQuery: "ws_1", repo: "acme/api", access: "repair" }));
    expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", undefined);
  });

  it("gives a publication write access to code and pull requests, and reads its checks", async () => {
    const res = await GET(makeRequest({ ...agent, repo: "acme/api", access: "repair_publish" }));
    expect(res.status).toBe(200);
    expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", {
      permissions: {
        contents: "write",
        pull_requests: "write",
        checks: "read",
        actions: "read",
        metadata: "read",
      },
      repositories: ["api"],
    });
  });

  it("gives the CI status read only read access, on the one repository", async () => {
    const res = await GET(
      makeRequest({ ...agent, repo: "acme/api", repoId: "990001", access: "repair_ci" }),
    );
    expect(res.status).toBe(200);
    expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", {
      permissions: {
        checks: "read",
        actions: "read",
        contents: "read",
        pull_requests: "read",
        metadata: "read",
      },
      repository_ids: [990001],
    });
    getInstallationTokenMock.mockClear();
    expect((await GET(makeRequest({ ...agent, access: "repair_ci" }))).status).toBe(400);
    expect(getInstallationTokenMock).not.toHaveBeenCalled();
  });

  it("scopes a repair token by the repository's id when the agent names it", async () => {
    for (const access of ["repair", "repair_publish", "repair_ci"]) {
      getInstallationTokenMock.mockClear();
      const res = await GET(makeRequest({ ...agent, repo: "acme/api", repoId: "990001", access }));
      expect(res.status).toBe(200);
      expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", {
        permissions: expect.any(Object),
        repository_ids: [990001],
      });
    }
  });

  it("refuses a malformed repository id, and ignores one outside a repair token", async () => {
    for (const repoId of ["0", "-1", "1.5", "abc", "99999999999999999999"]) {
      const res = await GET(
        makeRequest({ ...agent, repo: "acme/api", repoId, access: "repair_publish" }),
      );
      expect(res.status).toBe(400);
    }
    expect(getInstallationTokenMock).not.toHaveBeenCalled();
    await GET(makeRequest({ ...agent, repo: "acme/api", repoId: "990001" }));
    expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", {
      permissions: { contents: "read", pull_requests: "read", metadata: "read" },
      repositories: ["api"],
    });
  });

  it("refuses a publication token that names no repository", async () => {
    const res = await GET(makeRequest({ ...agent, access: "repair_publish" }));
    expect(res.status).toBe(400);
    expect(getInstallationTokenMock).not.toHaveBeenCalled();
  });

  it("never gives write access for another access value", async () => {
    for (const access of ["write", "REPAIR_PUBLISH", "repair_publish ", "toString", "__proto__"]) {
      getInstallationTokenMock.mockClear();
      await GET(makeRequest({ ...agent, repo: "acme/api", access }));
      expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", {
        permissions: { contents: "read", pull_requests: "read", metadata: "read" },
        repositories: ["api"],
      });
    }
  });

  it("ignores the publication access on the signed-in path", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    requireAuthMock.mockResolvedValue({ user: { id: "u_1" } });
    requireMembershipMock.mockResolvedValue({ membership: { role: "MEMBER" } });
    await GET(
      makeRequest({ workspaceIdQuery: "ws_1", repo: "acme/api", access: "repair_publish" }),
    );
    expect(getInstallationTokenMock).toHaveBeenCalledWith("1", "123456", "fake-key", undefined);
  });

  it("answers 403 when the installation has not accepted a requested permission", async () => {
    getInstallationTokenMock.mockRejectedValue(
      new GitHubApiError(422, "The permissions requested are not granted to this installation."),
    );
    const res = await GET(makeRequest({ ...agent, repo: "acme/api", access: "repair" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ reason: "permissions_not_granted" });
  });

  it("answers 404 when the installation cannot access the repository", async () => {
    getInstallationTokenMock.mockRejectedValue(
      new GitHubApiError(
        422,
        "There is at least one repository that does not exist or is not accessible to the parent installation.",
      ),
    );
    const res = await GET(makeRequest({ ...agent, repo: "acme/gone", access: "repair" }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ reason: "repository_not_accessible" });
  });
});
