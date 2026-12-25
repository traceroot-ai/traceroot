import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));

const findUniqueMock = vi.fn();
const updateMock = vi.fn();
vi.mock("@/lib/server/cloud", () => ({ isCloud: () => true }));
vi.mock("@traceroot/core", () => ({
  prisma: {
    accessKey: {
      findUnique: (...args: unknown[]) => findUniqueMock(...args),
      update: (...args: unknown[]) => updateMock(...args),
    },
  },
  PlanType: { FREE: "free" },
}));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

import { POST } from "./route";

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

/** A prisma accessKey row as the route's `findUnique` select shapes it. */
function accessKeyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "key-1",
    projectId: "proj-123",
    name: "CI key",
    keyHint: "tr-d0a3-57e3",
    scope: "ingest",
    expireTime: null,
    lastUseTime: null,
    project: {
      id: "proj-123",
      name: "My Project",
      deleteTime: null,
      workspace: {
        id: "ws-456",
        name: "My Workspace",
        billingPlan: "pro",
        ingestionBlocked: false,
      },
    },
    ...overrides,
  };
}

beforeEach(() => {
  findUniqueMock.mockReset();
  updateMock.mockReset();
  verifyInternalSecretMock.mockReset();
  verifyInternalSecretMock.mockReturnValue(true);
  updateMock.mockResolvedValue({});
});

describe("POST /api/internal/validate-api-key", () => {
  it("returns identity fields (project/workspace/key names + hint) on a valid key", async () => {
    findUniqueMock.mockResolvedValue(accessKeyRow());

    const res = await POST(makeRequest({ keyHash: "abc123" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      valid: true,
      projectId: "proj-123",
      projectName: "My Project",
      workspaceId: "ws-456",
      workspaceName: "My Workspace",
      keyName: "CI key",
      keyHint: "tr-d0a3-57e3",
      scope: "ingest",
      billingPlan: "pro",
      ingestionBlocked: false,
      expiresAt: null,
    });
    // A never-used key (lastUseTime null) gets its "last seen" stamped once.
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  describe("lastUseTime debounce", () => {
    const now = new Date("2026-01-01T00:05:00.000Z");

    beforeEach(() => {
      vi.useFakeTimers({ now });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ["older than 5 minutes", "2025-12-31T23:59:59.999Z"],
      ["exactly 5 minutes old", "2026-01-01T00:00:00.000Z"],
    ])("refreshes a value %s", async (_label, lastUseTime) => {
      findUniqueMock.mockResolvedValue(accessKeyRow({ lastUseTime: new Date(lastUseTime) }));

      const res = await POST(makeRequest({ keyHash: "abc123" }));

      expect(res.status).toBe(200);
      expect(updateMock).toHaveBeenCalledTimes(1);
      expect(updateMock).toHaveBeenCalledWith({
        where: { id: "key-1" },
        data: { lastUseTime: now },
      });
    });

    it("skips the write for a value under 5 minutes old", async () => {
      findUniqueMock.mockResolvedValue(
        accessKeyRow({ lastUseTime: new Date("2026-01-01T00:00:00.001Z") }),
      );

      const res = await POST(makeRequest({ keyHash: "abc123" }));

      expect(res.status).toBe(200);
      expect((await res.json()).valid).toBe(true);
      expect(updateMock).not.toHaveBeenCalled();
    });
  });

  it("returns keyName null when the access key is unnamed", async () => {
    findUniqueMock.mockResolvedValue(accessKeyRow({ name: null }));

    const res = await POST(makeRequest({ keyHash: "abc123" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.keyName).toBeNull();
  });

  it("reports an admin key's scope as admin", async () => {
    findUniqueMock.mockResolvedValue(accessKeyRow({ scope: "admin" }));

    const res = await POST(makeRequest({ keyHash: "abc123" }));
    const body = await res.json();

    expect(body.scope).toBe("admin");
  });

  it.each([["superuser"], [""], [null]])(
    "narrows an unrecognised stored scope (%j) to ingest",
    async (stored) => {
      findUniqueMock.mockResolvedValue(accessKeyRow({ scope: stored }));

      const res = await POST(makeRequest({ keyHash: "abc123" }));
      const body = await res.json();

      expect(body.valid).toBe(true);
      expect(body.scope).toBe("ingest");
    },
  );

  describe("read-scope capability handshake", () => {
    it("reports a read key to a caller that declares it enforces read", async () => {
      findUniqueMock.mockResolvedValue(accessKeyRow({ scope: "read" }));

      const res = await POST(makeRequest({ keyHash: "abc123", acceptsScopes: ["read"] }));
      const body = await res.json();

      expect(body).toMatchObject({ valid: true, scope: "read" });
      expect(updateMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["no marker", {}],
      ["an empty marker", { acceptsScopes: [] }],
      ["a marker without read", { acceptsScopes: ["READ", "other"] }],
    ])("refuses a read key to a caller with %s", async (_label, marker) => {
      // An older backend would narrow `read` to `ingest`, which can write, so it
      // is refused the key outright instead.
      findUniqueMock.mockResolvedValue(accessKeyRow({ scope: "read" }));

      const res = await POST(makeRequest({ keyHash: "abc123", ...marker }));
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.valid).toBe(false);
      expect(body.scope).toBeUndefined();
      expect(updateMock).not.toHaveBeenCalled();
    });

    it.each([["ingest"], ["admin"]])(
      "keeps answering a %s key to a caller with no marker",
      async (stored) => {
        findUniqueMock.mockResolvedValue(accessKeyRow({ scope: stored }));

        const res = await POST(makeRequest({ keyHash: "abc123" }));
        const body = await res.json();

        expect(body).toMatchObject({ valid: true, scope: stored });
      },
    );

    it("rejects a malformed marker as a bad request", async () => {
      const res = await POST(makeRequest({ keyHash: "abc123", acceptsScopes: "read" }));

      expect(res.status).toBe(400);
      expect(findUniqueMock).not.toHaveBeenCalled();
    });
  });

  it("rejects an unauthorized caller before touching the database", async () => {
    verifyInternalSecretMock.mockReturnValue(false);

    const res = await POST(makeRequest({ keyHash: "abc123" }));

    expect(res.status).toBe(401);
    expect(findUniqueMock).not.toHaveBeenCalled();
  });
});
