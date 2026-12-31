import { afterEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () => ({ user: { id: "customer" } }),
  requireProjectAccess: async () => ({}),
}));
import { GET } from "./route";
afterEach(() => vi.unstubAllGlobals());
it("forwards the signed browser cookie instead of an untrusted user header", async () => {
  const fetch = vi.fn(async () => new Response("data: {}\n\n"));
  vi.stubGlobal("fetch", fetch);
  const request = new NextRequest("http://localhost/api/projects/p/traces/t/live", {
    headers: { cookie: "better-auth.session_token=signed" },
  });
  const response = await GET(request, {
    params: Promise.resolve({ projectId: "p", traceId: "t" }),
  });
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/projects/p/traces/t/live"), {
    headers: { cookie: "better-auth.session_token=signed" },
    signal: request.signal,
  });
  expect(await response.text()).toBe("data: {}\n\n");
});

it("returns 502 when the upstream fetch fails", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new TypeError("fetch failed");
    }),
  );
  const request = new NextRequest("http://localhost/api/projects/p/traces/t/live");
  const response = await GET(request, {
    params: Promise.resolve({ projectId: "p", traceId: "t" }),
  });
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "Failed to connect to live stream" });
});

it.each([200, 204])("returns 502 when upstream responds %i with no body", async (status) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status })),
  );
  const request = new NextRequest("http://localhost/api/projects/p/traces/t/live");
  const response = await GET(request, {
    params: Promise.resolve({ projectId: "p", traceId: "t" }),
  });
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "Failed to connect to live stream" });
});

it("preserves upstream non-OK status codes and cancels the unused body", async () => {
  const cancel = vi.fn();
  const upstream = new Response(new ReadableStream({ cancel }), { status: 404 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => upstream),
  );
  const request = new NextRequest("http://localhost/api/projects/p/traces/t/live");
  const response = await GET(request, {
    params: Promise.resolve({ projectId: "p", traceId: "t" }),
  });
  expect(response.status).toBe(404);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(await response.json()).toEqual({ error: "Failed to connect to live stream" });
});
