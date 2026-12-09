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
const env = vi.hoisted(() => ({ LOOPS_ENABLED: "true" }));
vi.mock("@/env", () => ({ env }));

const updateLoopMock = vi.fn();
const deleteLoopMock = vi.fn();
vi.mock("@/lib/write-services/loops", () => ({
  updateLoop: (...args: unknown[]) => updateLoopMock(...args),
  deleteLoop: (...args: unknown[]) => deleteLoopMock(...args),
}));

const getPublicLoopMock = vi.fn();
vi.mock("@traceroot/core", () => ({ prisma: {} }));
vi.mock("@traceroot/core/loops", () => ({
  getPublicLoop: (...args: unknown[]) => getPublicLoopMock(...args),
}));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

import { prisma } from "@traceroot/core";
import { PATCH, DELETE } from "./route";

const params = { params: Promise.resolve({ id: "loop-1" }) };
const patchBody = { actorUserId: "u1", projectId: "p1", transport: "public-api", dryRun: true };
const deleteBody = { actorUserId: "u1", projectId: "p1", transport: "agent", reason: "replaced" };

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof PATCH>[0];
}

beforeEach(() => {
  env.LOOPS_ENABLED = "true";
  updateLoopMock.mockReset();
  deleteLoopMock.mockReset();
  getPublicLoopMock.mockReset();
  verifyInternalSecretMock.mockReset();
  verifyInternalSecretMock.mockReturnValue(true);
});

describe("PATCH /api/internal/write/loops/[id]", () => {
  it("rejects an unauthorized caller before touching the service", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    const res = await PATCH(makeRequest(patchBody), params);
    expect(res.status).toBe(401);
    expect(updateLoopMock).not.toHaveBeenCalled();
  });

  it("answers 404 while Loops are off", async () => {
    env.LOOPS_ENABLED = "false";
    const res = await PATCH(makeRequest(patchBody), params);
    expect(res.status).toBe(404);
    expect(updateLoopMock).not.toHaveBeenCalled();
  });

  it("returns 400 when the envelope is incomplete", async () => {
    const { actorUserId: _dropped, ...rest } = patchBody;
    const res = await PATCH(makeRequest(rest), params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "actorUserId is required" });
    expect(updateLoopMock).not.toHaveBeenCalled();
  });

  it("passes the service's 404 and name conflict through", async () => {
    updateLoopMock.mockResolvedValueOnce({ ok: false, status: 404, error: "Loop not found" });
    let res = await PATCH(makeRequest(patchBody), params);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Loop not found" });

    updateLoopMock.mockResolvedValueOnce({ ok: false, status: 409, error: "Name in use" });
    res = await PATCH(makeRequest(patchBody), params);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Name in use" });
  });

  it("forwards the whole body as the patch and answers with the public Loop", async () => {
    updateLoopMock.mockResolvedValue({ ok: true, data: { id: "loop-1" }, changed: ["dry_run"] });
    getPublicLoopMock.mockResolvedValue({ id: "loop-1", dryRun: true });

    const res = await PATCH(makeRequest(patchBody), params);

    expect(updateLoopMock).toHaveBeenCalledWith({
      actorUserId: "u1",
      projectId: "p1",
      loopId: "loop-1",
      patch: patchBody,
      provenance: { transport: "public-api", agentSessionId: null },
    });
    expect(getPublicLoopMock).toHaveBeenCalledWith(prisma, "p1", "loop-1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      updated: true,
      changed: ["dry_run"],
      loop: { id: "loop-1", dryRun: true },
    });
  });
});

describe("DELETE /api/internal/write/loops/[id]", () => {
  it("rejects an unauthorized caller before touching the service", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    const res = await DELETE(makeRequest(deleteBody), params);
    expect(res.status).toBe(401);
    expect(deleteLoopMock).not.toHaveBeenCalled();
  });

  it("answers 404 while Loops are off", async () => {
    env.LOOPS_ENABLED = "false";
    const res = await DELETE(makeRequest(deleteBody), params);
    expect(res.status).toBe(404);
    expect(deleteLoopMock).not.toHaveBeenCalled();
  });

  it("returns 400 without a reason", async () => {
    const { reason: _dropped, ...rest } = deleteBody;
    const res = await DELETE(makeRequest(rest), params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "reason is required" });
    expect(deleteLoopMock).not.toHaveBeenCalled();
  });

  it("passes the service's 404 through", async () => {
    deleteLoopMock.mockResolvedValue({ ok: false, status: 404, error: "Loop not found" });
    const res = await DELETE(makeRequest(deleteBody), params);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Loop not found" });
  });

  it("forwards the reason and answers with the deleted Loop", async () => {
    deleteLoopMock.mockResolvedValue({
      ok: true,
      data: { id: "loop-1", name: "Nightly triage" },
      reason: "replaced",
    });

    const res = await DELETE(makeRequest(deleteBody), params);

    expect(deleteLoopMock).toHaveBeenCalledWith({
      actorUserId: "u1",
      projectId: "p1",
      loopId: "loop-1",
      reason: "replaced",
      provenance: { transport: "agent", agentSessionId: null },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      deleted: true,
      reason: "replaced",
      loop: { id: "loop-1", name: "Nightly triage" },
    });
  });
});
