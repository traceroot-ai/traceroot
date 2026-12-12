import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  stop: vi.fn(),
  context: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: mocks.session, supportStop: mocks.stop } },
}));
vi.mock("@/lib/support/session", () => ({ impersonationContext: mocks.context }));
vi.mock("better-auth/next-js", () => ({
  toNextJsHandler: () => ({ GET: mocks.get, POST: mocks.post }),
}));
import { GET, POST } from "./route";
beforeEach(() => vi.resetAllMocks());
it("propagates failed recovery without reporting the dead session as active", async () => {
  mocks.session.mockResolvedValue({ session: { impersonatedBy: "staff" } });
  mocks.context.mockResolvedValue({ valid: false });
  mocks.stop.mockResolvedValue(new Response("Unavailable", { status: 503 }));
  const response = await GET(new NextRequest("http://localhost/api/auth/get-session"));
  expect(response.status).toBe(503);
  expect(mocks.get).not.toHaveBeenCalled();
});
it("routes the legacy exit URL through support recovery", async () => {
  mocks.stop.mockResolvedValue(Response.json({ restored: true }));
  const response = await POST(
    new NextRequest("http://localhost/api/auth/admin/stop-impersonating", { method: "POST" }),
  );
  expect(response.status).toBe(200);
  expect(mocks.stop).toHaveBeenCalledOnce();
  expect(mocks.post).not.toHaveBeenCalled();
});
it("keeps legacy unaudited starts blocked", async () => {
  expect(
    (
      await POST(
        new NextRequest("http://localhost/api/auth/admin/impersonate-user", { method: "POST" }),
      )
    ).status,
  ).toBe(403);
});
it("recovers an expired session on get-session using only a restore-cookie hint", async () => {
  mocks.session.mockResolvedValue(null);
  mocks.stop.mockResolvedValue(
    new Response(null, { headers: { "set-cookie": "better-auth.session_token=restored; Path=/" } }),
  );
  mocks.get.mockResolvedValue(Response.json({ user: { id: "staff" } }));
  const response = await GET(
    new NextRequest("http://localhost/api/auth/get-session", {
      headers: { cookie: "better-auth.support_original=signed" },
    }),
  );
  expect(mocks.stop).toHaveBeenCalledOnce();
  expect(mocks.get.mock.calls[0][0].headers.get("cookie")).toContain(
    "better-auth.session_token=restored",
  );
  expect(response.headers.get("set-cookie")).toContain("session_token=restored");
});

it("answers 503 temporarily_unavailable when /oauth2/token hits a database outage", async () => {
  mocks.session.mockResolvedValue(null);
  mocks.post.mockRejectedValue(
    Object.assign(new Error("Can't reach database server"), { code: "P1001" }),
  );
  const response = await POST(
    new NextRequest("http://localhost/api/auth/oauth2/token", { method: "POST" }),
  );
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  await expect(response.json()).resolves.toEqual({
    error: "temporarily_unavailable",
    error_description: "Database temporarily unavailable. Please retry.",
  });
});

it("answers 503 temporarily_unavailable when a database outage is wrapped in cause", async () => {
  mocks.session.mockRejectedValue(
    new Error("query failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    }),
  );
  const response = await POST(
    new NextRequest("http://localhost/api/auth/oauth2/token", { method: "POST" }),
  );
  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toMatchObject({ error: "temporarily_unavailable" });
});

it("does not mask non-outage errors on /oauth2/token as 503", async () => {
  mocks.session.mockResolvedValue(null);
  mocks.post.mockRejectedValue(new Error("unexpected failure"));
  await expect(
    POST(new NextRequest("http://localhost/api/auth/oauth2/token", { method: "POST" })),
  ).rejects.toThrow("unexpected failure");
});

it("does not treat PrismaClientInitializationError P1000 (bad credentials) as a retryable 503", async () => {
  mocks.session.mockResolvedValue(null);
  const authError = Object.assign(new Error("Authentication failed"), {
    name: "PrismaClientInitializationError",
    errorCode: "P1000",
  });
  mocks.post.mockRejectedValue(authError);
  await expect(
    POST(new NextRequest("http://localhost/api/auth/oauth2/token", { method: "POST" })),
  ).rejects.toThrow("Authentication failed");
});
