import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCallerAccess } from "../caller-access.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ hasAccess: true, role, isDemoViewer: false }), {
          status: 200,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const access = await resolveCallerAccess({
      userId: "u1",
      projectId: "p1",
      uiBaseUrl: "http://ui.test",
    });

    expect(access).toEqual({ readOnly: false, role, isDemoViewer: false });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://ui.test/api/internal/validate-project-access",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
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
      false,
    ],
    ["missing role", new Response(JSON.stringify({ hasAccess: true }), { status: 200 }), false],
    ["hasAccess false", new Response(JSON.stringify({ hasAccess: false }), { status: 200 }), true],
    ["non-ok response", new Response("error", { status: 500 }), true],
  ])("fails closed to read-only on %s", async (_label, response, expectsWarn) => {
    vi.stubEnv("INTERNAL_API_SECRET", "super-secret-value");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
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
    if (expectsWarn) {
      expect(warnSpy).toHaveBeenCalledOnce();
      const warning = warnSpy.mock.calls[0].join(" ");
      expect(warning).toContain("u1");
      expect(warning).toContain("p1");
      expect(warning).not.toContain("super-secret-value");
      if (response.status !== 200) expect(warning).toContain(String(response.status));
    }
  });

  it("fails closed to read-only when fetch rejects", async () => {
    vi.stubEnv("INTERNAL_API_SECRET", "super-secret-value");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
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
    expect(warnSpy).toHaveBeenCalledOnce();
    const warning = warnSpy.mock.calls[0].join(" ");
    expect(warning).toContain("network down");
    expect(warning).toContain("u1");
    expect(warning).toContain("p1");
    expect(warning).not.toContain("super-secret-value");
  });
});
