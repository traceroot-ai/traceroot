import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: class {
    status: number;
    constructor(_body: unknown, init?: { status?: number }) {
      this.status = init?.status ?? 200;
    }
    static json = (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    });
  },
}));

const findUniqueMock = vi.fn();
const deleteManyMock = vi.fn();
const updateMock = vi.fn();
vi.mock("@/lib/server/cloud", () => ({ isCloud: () => true }));
vi.mock("@traceroot/core", () => ({
  prisma: {
    accessKey: {
      findUnique: (...a: unknown[]) => findUniqueMock(...a),
      deleteMany: (...a: unknown[]) => deleteManyMock(...a),
      update: (...a: unknown[]) => updateMock(...a),
    },
  },
}));

import { DELETE } from "./route";

/** The authenticating key's row, as `requireApiKeyProject` selects it. */
function authRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "ak_caller",
    expireTime: null,
    scope: "admin",
    project: { id: "proj-A", name: "demo", deleteTime: null, workspace: { id: "ws-1" } },
    ...overrides,
  };
}

function request() {
  return {
    headers: new Headers({
      authorization: "Bearer tr-caller",
      "X-Internal-Secret": process.env.INTERNAL_API_SECRET!,
    }),
  } as unknown as Parameters<typeof DELETE>[0];
}

const params = (keyId: string) => ({ params: Promise.resolve({ keyId }) });

beforeEach(() => {
  vi.clearAllMocks();
  updateMock.mockResolvedValue({});
  deleteManyMock.mockResolvedValue({ count: 1 });
  // First findUnique authenticates the caller; the second looks up the target.
  findUniqueMock.mockResolvedValueOnce(authRow());
});

describe("DELETE /api/public/api-keys/{keyId}", () => {
  it("revokes a key in the caller's project", async () => {
    findUniqueMock.mockResolvedValueOnce({ id: "ak_old", projectId: "proj-A" });
    const res = await DELETE(request(), params("ak_old"));
    expect(res.status).toBe(204);
    // Scoped to the authorized project, so the delete itself can never reach
    // outside the row the ownership lookup approved.
    expect(deleteManyMock).toHaveBeenCalledWith({
      where: { id: "ak_old", projectId: "proj-A" },
    });
  });

  it("reports a key in ANOTHER project as absent, not forbidden", async () => {
    // 404 rather than 403: the caller has no business learning that an id it
    // cannot touch exists.
    findUniqueMock.mockResolvedValueOnce({ id: "ak_other", projectId: "proj-B" });
    const res = await DELETE(request(), params("ak_other"));
    expect(res.status).toBe(404);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });

  it("404s an unknown key", async () => {
    findUniqueMock.mockResolvedValueOnce(null);
    expect((await DELETE(request(), params("nope"))).status).toBe(404);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });

  it("refuses to revoke the key making the request", async () => {
    // Honouring it would revoke the caller's own credential mid-flight and make
    // the result of any retry ambiguous. Rotation is mint-verify-then-revoke.
    findUniqueMock.mockResolvedValueOnce({ id: "ak_caller", projectId: "proj-A" });
    const res = await DELETE(request(), params("ak_caller"));
    expect(res.status).toBe(409);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });

  it("is a 204 when the row vanishes between the lookup and the delete", async () => {
    // Two concurrent revokes of one id, or a revoke racing a deletion in the
    // dashboard. `delete` raised P2025 here, which surfaced as a 500 and the
    // gateway relayed as one — a server error for an outcome that was achieved.
    findUniqueMock.mockResolvedValueOnce({ id: "ak_old", projectId: "proj-A" });
    deleteManyMock.mockResolvedValue({ count: 0 });
    const res = await DELETE(request(), params("ak_old"));
    expect(res.status).toBe(204);
  });

  it.each(["ingest", "something-new"])(
    "refuses revocation to a key whose stored scope is %s",
    async (scope) => {
      // The only guard on this path: the gateway in front of it is not in the
      // way of a caller who reaches the control plane directly, so without the
      // admin requirement a leaked application credential could revoke every
      // key in its project. An unrecognised scope fails closed the same way.
      findUniqueMock.mockReset();
      findUniqueMock.mockResolvedValueOnce(authRow({ scope }));
      // A revocable target in the caller's own project, so the refusal is the
      // only thing standing between this request and a 204.
      findUniqueMock.mockResolvedValueOnce({ id: "ak_old", projectId: "proj-A" });
      const res = await DELETE(request(), params("ak_old"));
      expect(res.status).toBe(403);
      expect(deleteManyMock).not.toHaveBeenCalled();
    },
  );

  it("rejects an unauthenticated request before touching the database", async () => {
    findUniqueMock.mockReset();
    findUniqueMock.mockResolvedValue(null);
    const res = await DELETE(request(), params("ak_old"));
    expect(res.status).toBe(401);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });
});
