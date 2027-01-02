import { beforeEach, describe, expect, it, vi } from "vitest";

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

const requireAuth = vi.fn();
const requireWorkspaceMembership = vi.fn();
const update = vi.fn();
const list = vi.fn();
const findUnique = vi.fn();
const getClientForTeam = vi.fn(async () => ({ conversations: { list } }));

vi.mock("@/lib/auth-helpers", () => ({ requireAuth, requireWorkspaceMembership }));
vi.mock("@traceroot/core", () => ({
  prisma: { slackIntegration: { update, findUnique } },
}));
vi.mock("@traceroot/slack", () => ({ getClientForTeam }));

describe("POST /api/workspaces/[workspaceId]/slack/channel", () => {
  beforeEach(() => {
    list.mockReset();
    update.mockReset();
  });

  it("403s for non-ADMIN", async () => {
    requireAuth.mockResolvedValue({ user: { id: "u_1" } });
    requireWorkspaceMembership.mockResolvedValue({
      error: new Response(JSON.stringify({ error: "..." }), { status: 403 }),
    });
    const { POST } = await import("./route");
    const res = await POST(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({ channelId: "C1", channelName: "ops" }),
      }) as any,
      { params: Promise.resolve({ workspaceId: "ws_1" }) },
    );
    expect(res.status).toBe(403);
  });

  it("saves channelId/channelName for ADMIN", async () => {
    requireAuth.mockResolvedValue({ user: { id: "u_1" } });
    requireWorkspaceMembership.mockResolvedValue({ membership: {} });
    findUnique.mockResolvedValue({ teamId: "T1" });
    update.mockResolvedValue({});
    const { POST } = await import("./route");
    const res = await POST(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({ channelId: "C1", channelName: "ops" }),
      }) as any,
      { params: Promise.resolve({ workspaceId: "ws_1" }) },
    );
    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledWith({
      where: { workspaceId: "ws_1" },
      data: { channelId: "C1", channelName: "ops" },
    });
  });

  async function postName(channelId: string) {
    requireAuth.mockResolvedValue({ user: { id: "u_1" } });
    requireWorkspaceMembership.mockResolvedValue({ membership: {} });
    findUnique.mockResolvedValue({ teamId: "T1" });
    update.mockResolvedValue({});
    const { POST } = await import("./route");
    return POST(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({ channelId, channelName: channelId.slice(1) }),
      }) as any,
      { params: Promise.resolve({ workspaceId: "ws_1" }) },
    );
  }

  const page = (channels: { id: string; name: string }[], next_cursor = "") => ({
    ok: true,
    channels,
    response_metadata: { next_cursor },
  });

  it("resolves a manual #name entry to its id, past the first page", async () => {
    list
      .mockResolvedValueOnce(page([{ id: "C1", name: "ops-old" }], "p2"))
      .mockResolvedValueOnce(page([{ id: "C42", name: "ops" }], "p3"));
    const res = await postName("#Ops");
    expect(res.status).toBe(200);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "p2" }));
    expect(update).toHaveBeenCalledWith({
      where: { workspaceId: "ws_1" },
      data: { channelId: "C42", channelName: "ops" },
    });
  });

  it("404s and saves nothing when no channel has that name", async () => {
    list.mockResolvedValue(page([{ id: "C1", name: "ops-old" }]));
    const res = await postName("#ops");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "channel_not_found" });
    expect(update).not.toHaveBeenCalled();
  });

  it("looks in public channels only when the install can't list private ones", async () => {
    list
      .mockRejectedValueOnce(
        Object.assign(new Error("missing_scope"), { data: { error: "missing_scope" } }),
      )
      .mockResolvedValueOnce(page([{ id: "C42", name: "ops" }]));
    const res = await postName("#ops");
    expect(res.status).toBe(200);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ types: "public_channel" }));
  });
});
