import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

const { get, save, clear, test, membership } = vi.hoisted(() => ({
  get: vi.fn(),
  save: vi.fn(),
  clear: vi.fn(),
  test: vi.fn(),
  membership: vi.fn(),
}));
vi.mock("@/lib/write-services/signal-webhook", () => ({
  getSignalWebhook: get,
  saveSignalWebhook: save,
  clearSignalWebhook: clear,
  testSignalWebhook: test,
}));
vi.mock("@/lib/auth-helpers", async () => {
  const { NextResponse } = await import("next/server");
  return {
    requireAuth: async () => ({ user: { id: "u1" } }),
    requireWorkspaceMembership: membership,
    errorResponse: (message: string, status: number) =>
      NextResponse.json({ error: message }, { status }),
    successResponse: <T>(data: T, status = 200) => NextResponse.json(data, { status }),
  };
});

import { DELETE, GET, PUT } from "./route";
import { POST as TEST } from "./test/route";

const ctx = { params: Promise.resolve({ workspaceId: "w1", projectId: "p1" }) } as never;
const req = (method: string, body?: unknown) =>
  new Request("http://t/api", {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  membership.mockResolvedValue({ membership: { role: "ADMIN" } });
});

describe("signal-webhook routes", () => {
  it("every method requires ADMIN and does nothing for a lower role", async () => {
    const { NextResponse } = await import("next/server");
    membership.mockResolvedValue({ error: NextResponse.json({ error: "no" }, { status: 403 }) });
    for (const call of [
      () => GET(req("GET"), ctx),
      () => PUT(req("PUT", { enabled: true, url: "https://a.example.com" }), ctx),
      () => DELETE(req("DELETE"), ctx),
      () => TEST(req("POST"), ctx),
    ]) {
      expect((await call()).status).toBe(403);
    }
    expect(membership).toHaveBeenCalledTimes(4);
    for (const call of membership.mock.calls) expect(call[2]).toBe("ADMIN");
    expect(get).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(test).not.toHaveBeenCalled();
  });

  it("GET returns the config", async () => {
    get.mockResolvedValue({
      ok: true,
      data: { enabled: true, url: "https://a.example.com", secret_last4: "beef" },
    });
    const res = await GET(req("GET"), ctx);
    expect(await res.json()).toEqual({
      enabled: true,
      url: "https://a.example.com",
      secret_last4: "beef",
    });
  });

  it("PUT returns the secret only when the save created it", async () => {
    save.mockResolvedValueOnce({
      ok: true,
      data: {
        config: { enabled: true, url: "https://a.example.com", secret_last4: "beef" },
        secret: "trwhsec_X",
      },
    });
    expect(
      await (await PUT(req("PUT", { enabled: true, url: "https://a.example.com" }), ctx)).json(),
    ).toMatchObject({
      secret: "trwhsec_X",
    });
    save.mockResolvedValueOnce({
      ok: true,
      data: { config: { enabled: false, url: "https://a.example.com", secret_last4: "beef" } },
    });
    expect(await (await PUT(req("PUT", { enabled: false }), ctx)).json()).not.toHaveProperty(
      "secret",
    );
  });

  it("PUT maps a service refusal to its status and validates field types", async () => {
    save.mockResolvedValue({ ok: false, status: 400, error: "bad url" });
    expect((await PUT(req("PUT", { url: "http://x" }), ctx)).status).toBe(400);
    expect((await PUT(req("PUT", { enabled: "yes" }), ctx)).status).toBe(400);
    expect((await PUT(req("PUT", { url: 5 }), ctx)).status).toBe(400);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("test route ignores any body and tests the saved url", async () => {
    test.mockResolvedValue({ ok: true, data: { ok: true, status: 200, duration_ms: 3 } });
    const res = await TEST(req("POST", { url: "https://evil.example.com" }), ctx);
    expect(await res.json()).toEqual({ ok: true, status: 200, duration_ms: 3 });
    expect(test).toHaveBeenCalledWith({ actorUserId: "u1", workspaceId: "w1", projectId: "p1" });
  });
});
