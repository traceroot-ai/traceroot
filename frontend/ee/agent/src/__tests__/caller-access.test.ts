import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCallerAccess } from "../caller-access.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("resolveCallerAccess", () => {
  it("keeps system/RCA sessions non-read-only without calling UI", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const access = await resolveCallerAccess({
      userId: "",
      projectId: "p1",
      uiBaseUrl: "http://ui.test",
    });

    expect(access).toEqual({ readOnly: false, role: null, isDemoViewer: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["MEMBER", "ADMIN", "OWNER"])("allows write access for %s", async (role) => {
    vi.stubEnv("INTERNAL_API_SECRET", "test-secret");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ hasAccess: true, role, isDemoViewer: false }), {
            status: 200,
          }),
      ),
    );

    const access = await resolveCallerAccess({
      userId: "u1",
      projectId: "p1",
      uiBaseUrl: "http://ui.test",
    });

    expect(access).toEqual({ readOnly: false, role, isDemoViewer: false });
  });

  it("forces read-only for VIEWER", async () => {
    vi.stubEnv("INTERNAL_API_SECRET", "test-secret");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ hasAccess: true, role: "VIEWER", isDemoViewer: false }), {
            status: 200,
          }),
      ),
    );

    const access = await resolveCallerAccess({
      userId: "u1",
      projectId: "p1",
      uiBaseUrl: "http://ui.test",
    });

    expect(access).toEqual({ readOnly: true, role: "VIEWER", isDemoViewer: false });
  });

  it("forces read-only for demo viewers even when role is MEMBER", async () => {
    vi.stubEnv("INTERNAL_API_SECRET", "test-secret");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ hasAccess: true, role: "MEMBER", isDemoViewer: true }), {
            status: 200,
          }),
      ),
    );

    const access = await resolveCallerAccess({
      userId: "u1",
      projectId: "p1",
      uiBaseUrl: "http://ui.test",
    });

    expect(access).toEqual({ readOnly: true, role: "MEMBER", isDemoViewer: true });
  });

  it.each([
    [
      "unknown role",
      new Response(JSON.stringify({ hasAccess: true, role: "GUEST" }), { status: 200 }),
    ],
    ["missing role", new Response(JSON.stringify({ hasAccess: true }), { status: 200 })],
    ["hasAccess false", new Response(JSON.stringify({ hasAccess: false }), { status: 200 })],
    ["non-ok response", new Response("error", { status: 500 })],
  ])("fails closed to read-only on %s", async (_label, response) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response),
    );

    const access = await resolveCallerAccess({
      userId: "u1",
      projectId: "p1",
      uiBaseUrl: "http://ui.test",
    });

    expect(access.readOnly).toBe(true);
  });

  it("fails closed to read-only when fetch rejects", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );

    const access = await resolveCallerAccess({
      userId: "u1",
      projectId: "p1",
      uiBaseUrl: "http://ui.test",
    });

    expect(access.readOnly).toBe(true);
  });
});
