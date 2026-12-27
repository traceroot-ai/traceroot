import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  detectors: vi.fn(),
  auth: vi.fn(),
  access: vi.fn(),
}));
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("@traceroot/core", async () => ({
  Prisma: (await import("@prisma/client")).Prisma,
  prisma: { $queryRaw: mocks.queryRaw, detector: { findMany: mocks.detectors } },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: mocks.auth,
  requireProjectAccess: mocks.access,
  errorResponse: (message: string, status: number) => Response.json({ error: message }, { status }),
  successResponse: (body: unknown) => Response.json(body),
}));

import * as listRoute from "./route";
import * as detailRoute from "./[source]/[scorerId]/route";
import { catalogId } from "@/lib/scorers/catalog";
import { CATALOG_WINDOWS } from "@/lib/scorers/read";

const at = new Date("2026-12-20T12:00:00Z");
const params = { params: Promise.resolve({ projectId: "p1" }) };
function request(query = "") {
  return { nextUrl: new URL(`http://localhost/scorers${query}`) } as never;
}
function descriptor(name: string) {
  return {
    runId: `r-${name}`,
    evaluationId: "e1",
    startedAt: at,
    definitionHash: `h-${name}`,
    descriptor: { name, version: "v1", scorer_type: "code" },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "u1" } });
  mocks.access.mockResolvedValue({ project: { id: "p1" } });
  mocks.queryRaw.mockResolvedValue([]);
  mocks.detectors.mockResolvedValue([]);
});

describe("read-only scorer routes", () => {
  it("authorizes the project before any reads and rejects unauthenticated callers", async () => {
    mocks.auth.mockResolvedValue({
      error: Response.json({ error: "Unauthorized" }, { status: 401 }),
    });
    expect((await listRoute.GET(request(), params)).status).toBe(401);
    expect(mocks.access).not.toHaveBeenCalled();
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it("honors deleted/project membership errors before detail reads", async () => {
    mocks.access.mockResolvedValue({
      error: Response.json({ error: "Not found" }, { status: 404 }),
    });
    const res = await detailRoute.GET(request(), {
      params: Promise.resolve({ projectId: "p2", source: "sdk", scorerId: catalogId("grade") }),
    });
    expect(res.status).toBe(404);
    expect(mocks.access).toHaveBeenCalledWith("u1", "p2");
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it("only exports GET and rejects invalid source, limit, method and cursor", async () => {
    expect(Object.keys(listRoute)).toEqual(["GET"]);
    expect(Object.keys(detailRoute)).toEqual(["GET"]);
    for (const query of [
      "?source=other",
      "?method=python",
      "?limit=0",
      "?limit=101",
      "?limit=1.5",
      "?cursor=not-json",
    ]) {
      const res = await listRoute.GET(request(query), params);
      expect(res.status, query).toBe(400);
    }
    expect(
      await detailRoute.GET(request(), {
        params: Promise.resolve({ projectId: "p1", source: "detector", scorerId: "../" }),
      }),
    ).toHaveProperty("status", 400);
    expect(
      await detailRoute.GET(request(), {
        params: Promise.resolve({ projectId: "p1", source: "other", scorerId: "a" }),
      }),
    ).toHaveProperty("status", 404);
  });

  it("paginates source-specific definitions and advertises read-only windows", async () => {
    mocks.queryRaw.mockImplementation(async (query: { sql: string }) =>
      query.sql.includes("AS descriptor") ? [descriptor("a"), descriptor("b")] : [],
    );
    const first = await (await listRoute.GET(request("?source=sdk&limit=1"), params)).json();
    expect(first.data.map((x: { name: string }) => x.name)).toEqual(["a"]);
    expect(first.meta).toMatchObject({ readOnly: true, windowed: false });
    expect(first.meta.nextCursor).toBeTypeOf("string");
    const second = await (
      await listRoute.GET(request(`?source=sdk&limit=1&cursor=${first.meta.nextCursor}`), params)
    ).json();
    expect(second.data.map((x: { name: string }) => x.name)).toEqual(["b"]);
    expect(second.meta.nextCursor).toBeNull();
  });

  it("bounds reads, parameterizes project IDs and excludes hidden loop history", async () => {
    const huge = Array.from({ length: CATALOG_WINDOWS.definitions + 1 }, (_, i) =>
      descriptor(`s${i}`),
    );
    mocks.queryRaw.mockImplementation(async (query: { sql: string }) =>
      query.sql.includes("AS descriptor") ? huge : [],
    );
    const response = await (await listRoute.GET(request(), params)).json();
    expect(response.meta.windowed).toBe(true);
    for (const [query] of mocks.queryRaw.mock.calls as [{ sql: string; values: unknown[] }][]) {
      expect(query.sql).toContain("LIMIT");
      expect(query.values).toContain("p1");
      expect(query.sql).not.toContain("'p1'");
      if (query.sql.includes("detector_replay_runs"))
        expect(query.sql).toContain("d.owner = 'user'");
    }
    expect(
      mocks.queryRaw.mock.calls.some((call) => {
        const query = call[0] as { sql: string; values: unknown[] };
        return query.sql.includes("d.owner::text") && query.values.includes("user");
      }),
    ).toBe(true);
  });

  it("returns an observed SDK detail without changing old scorer endpoints", async () => {
    mocks.queryRaw.mockImplementation(async (query: { sql: string }) =>
      query.sql.includes("AS descriptor") ? [descriptor("grade")] : [],
    );
    const response = await detailRoute.GET(request(), {
      params: Promise.resolve({ projectId: "p1", source: "sdk", scorerId: catalogId("grade") }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toMatchObject({ source: "sdk", key: "grade", method: "code" });
    expect(body.meta).toEqual({ readOnly: true, windowed: false });
    expect(mocks.detectors).not.toHaveBeenCalled();
  });

  it("returns 404 honestly when an identity is absent from its bounded observed window", async () => {
    const response = await detailRoute.GET(request(), {
      params: Promise.resolve({ projectId: "p1", source: "sdk", scorerId: catalogId("missing") }),
    });
    expect(response.status).toBe(404);
    expect((await response.json()).error).toContain("observed window");
  });
});
