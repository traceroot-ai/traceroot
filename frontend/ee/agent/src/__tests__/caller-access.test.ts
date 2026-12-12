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

    expect(access).toEqual({
      readOnly: false,
      role: null,
      isDemoViewer: false,
      confirmed: true,
    });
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

    expect(access).toEqual({
      readOnly: false,
      role,
      isDemoViewer: false,
      confirmed: true,
    });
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

    expect(access).toEqual({
      readOnly: true,
      role: "VIEWER",
      isDemoViewer: false,
      confirmed: true,
    });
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

    expect(access).toEqual({
      readOnly: true,
      role: "MEMBER",
      isDemoViewer: true,
      confirmed: true,
    });
  });

  it.each([
    [
      "unknown role",
      new Response(JSON.stringify({ hasAccess: true, role: "GUEST", isDemoViewer: false }), {
        status: 200,
      }),
      false,
      true,
    ],
    [
      "hasAccess false",
      new Response(JSON.stringify({ hasAccess: false }), { status: 200 }),
      true,
      true,
    ],
    [
      "missing role",
      new Response(JSON.stringify({ hasAccess: true, isDemoViewer: false }), { status: 200 }),
      true,
      false,
    ],
    [
      "missing isDemoViewer with MEMBER role",
      new Response(JSON.stringify({ hasAccess: true, role: "MEMBER" }), { status: 200 }),
      true,
      false,
    ],
    [
      "null isDemoViewer with ADMIN role",
      new Response(JSON.stringify({ hasAccess: true, role: "ADMIN", isDemoViewer: null }), {
        status: 200,
      }),
      true,
      false,
    ],
    [
      "string isDemoViewer with MEMBER role",
      new Response(JSON.stringify({ hasAccess: true, role: "MEMBER", isDemoViewer: "false" }), {
        status: 200,
      }),
      true,
      false,
    ],
    [
      "numeric isDemoViewer with ADMIN role",
      new Response(JSON.stringify({ hasAccess: true, role: "ADMIN", isDemoViewer: 0 }), {
        status: 200,
      }),
      true,
      false,
    ],
    ["non-ok response", new Response("error", { status: 500 }), true, false],
    ["unparseable JSON body", new Response("not-json{{{", { status: 200 }), true, false],
    ["malformed null body", new Response("null", { status: 200 }), true, false],
    [
      "malformed non-boolean hasAccess",
      new Response(JSON.stringify({ hasAccess: "yes", role: "MEMBER" }), { status: 200 }),
      true,
      false,
    ],
  ])(
    "fails closed to read-only on %s (confirmed=%s)",
    async (_label, response, expectsWarn, expectedConfirmed) => {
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
      expect(access.confirmed).toBe(expectedConfirmed);
      if (expectsWarn) {
        expect(warnSpy).toHaveBeenCalledOnce();
        const warning = warnSpy.mock.calls[0].join(" ");
        expect(warning).toContain("u1");
        expect(warning).toContain("p1");
        expect(warning).not.toContain("super-secret-value");
        if (response.status !== 200) expect(warning).toContain(String(response.status));
      }
    },
  );

  it.each([
    ["fetch rejects", new Error("network down"), "network down"],
    [
      "fetch times out",
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      "aborted due to timeout",
    ],
  ])("fails closed with confirmed=false when %s", async (_label, thrown, expectedMsg) => {
    vi.stubEnv("INTERNAL_API_SECRET", "super-secret-value");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw thrown;
      }),
    );

    const access = await resolveCallerAccess({
      userId: "u1",
      projectId: "p1",
      uiBaseUrl: "http://ui.test",
    });

    expect(access).toEqual({
      readOnly: true,
      role: null,
      isDemoViewer: false,
      confirmed: false,
    });
    expect(warnSpy).toHaveBeenCalledOnce();
    const warning = warnSpy.mock.calls[0].join(" ");
    expect(warning).toContain(expectedMsg);
    expect(warning).toContain("u1");
    expect(warning).toContain("p1");
    expect(warning).not.toContain("super-secret-value");
  });
});
