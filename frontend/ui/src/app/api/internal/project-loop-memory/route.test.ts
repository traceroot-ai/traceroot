import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({ NextRequest: class {}, NextResponse: Response }));
const env = vi.hoisted(() => ({ LOOPS_ENABLED: "true" }));
vi.mock("@/env", () => ({ env }));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

const findManyMock = vi.hoisted(() => vi.fn());
// Only the prisma client is replaced: the query and the note's shape are core's own.
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: { loopMemory: { findMany: findManyMock } },
}));

import { POST } from "./route";

function post(body: unknown) {
  return POST({ json: async () => body } as unknown as Parameters<typeof POST>[0]);
}

const noteRow = {
  id: "note-1",
  projectId: "proj-1",
  loopId: "loop-1",
  loop: { name: "Tool errors" },
  key: "known-noise",
  content: "Search times out on Mondays.",
  expiresAt: null,
  updatedByRunId: "run-1",
  updateTime: new Date("2026-12-01T09:00:00Z"),
};

beforeEach(() => {
  vi.resetAllMocks();
  env.LOOPS_ENABLED = "true";
  verifyInternalSecretMock.mockReturnValue(true);
  findManyMock.mockResolvedValue([noteRow]);
});

describe("POST /api/internal/project-loop-memory", () => {
  it("rejects an unauthorized caller before saying whether Loops are on", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    env.LOOPS_ENABLED = "false";

    const res = await post({ projectId: "proj-1" });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it("answers 404 while Loops are off", async () => {
    env.LOOPS_ENABLED = "false";

    const res = await post({ projectId: "proj-1" });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Loops are not enabled on this deployment" });
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON with a 400", async () => {
    const res = await POST({
      json: async () => {
        throw new Error("bad json");
      },
    } as unknown as Parameters<typeof POST>[0]);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid JSON" });
  });

  it.each([{}, { projectId: "" }])("rejects %j with a 400", async (body) => {
    const res = await post(body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "projectId is required" });
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it("lists the project's notes that have not expired, newest first", async () => {
    const res = await post({ projectId: "proj-1" });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      notes: [
        {
          id: "note-1",
          loopId: "loop-1",
          loopName: "Tool errors",
          key: "known-noise",
          content: "Search times out on Mondays.",
          expiresAt: null,
          expired: false,
          updatedByRunId: "run-1",
          updateTime: "2026-12-01T09:00:00.000Z",
        },
      ],
    });
    expect(findManyMock.mock.calls[0][0]).toMatchObject({
      where: {
        projectId: "proj-1",
        OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
      },
      orderBy: { updateTime: "desc" },
      take: 50,
    });
  });

  it("includes expired notes on request, still only the project's", async () => {
    await post({ projectId: "proj-1", includeExpired: true });

    expect(findManyMock.mock.calls[0][0].where).toEqual({ projectId: "proj-1" });
  });

  it.each([
    [999, 200],
    [0, 1],
  ])("clamps a limit of %i to %i", async (limit, take) => {
    await post({ projectId: "proj-1", limit });

    expect(findManyMock.mock.calls[0][0].take).toBe(take);
  });
});
