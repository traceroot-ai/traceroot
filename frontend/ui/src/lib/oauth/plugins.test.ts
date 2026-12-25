import { afterEach, describe, expect, it, vi } from "vitest";

const logMock = vi.fn();
vi.mock("@/lib/oauth/refresh-reuse-log", () => ({
  logRefreshTokenReuse: (...args: unknown[]) => logMock(...args),
}));
vi.mock("@traceroot/core", () => ({ prisma: {} }));
const requestLogMock = vi.fn();
const resultLogMock = vi.fn();
vi.mock("@/lib/oauth/token-log", () => ({
  logTokenRequest: (...args: unknown[]) => requestLogMock(...args),
  logTokenResult: (...args: unknown[]) => resultLogMock(...args),
}));

const cimdOptionsMock = vi.fn();
vi.mock("@/lib/oauth/client-metadata-documents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/oauth/client-metadata-documents")>();
  return {
    ...actual,
    mcpCimdOptions: (...args: Parameters<typeof actual.mcpCimdOptions>) => {
      cimdOptionsMock(...args);
      return actual.mcpCimdOptions(...args);
    },
  };
});

import { mcpOAuthPlugins, oauthTokenRequest } from "./plugins";

const RESOURCE = "https://mcp.example.com/mcp";

describe("mcpOAuthPlugins", () => {
  it("runs our hooks before the provider, and cimd after it", () => {
    expect(mcpOAuthPlugins(RESOURCE).map((plugin) => plugin.id)).toEqual([
      "oauth-impersonation-guard",
      "oauth-consent-update-guard",
      "oauth-default-resource",
      "oauth-default-scope",
      "oauth-token-request",
      "oauth-provider",
      "cimd",
    ]);
  });

  it("keeps unsigned clients off unless asked", () => {
    cimdOptionsMock.mockClear();
    mcpOAuthPlugins(RESOURCE);
    expect(cimdOptionsMock).toHaveBeenLastCalledWith(undefined, {});
  });

  it("passes the unsigned-clients switch on to cimd", () => {
    cimdOptionsMock.mockClear();
    mcpOAuthPlugins(RESOURCE, { unsignedClients: true });
    expect(cimdOptionsMock).toHaveBeenLastCalledWith(undefined, { unsignedClients: true });
  });
});

describe("the token request hook", () => {
  const [hook] = oauthTokenRequest(RESOURCE).hooks.before;
  const headers = new Headers();
  const run = (body: unknown) =>
    (hook.handler as unknown as (c: unknown) => Promise<unknown>)({ body, headers, context: {} });

  afterEach(() => {
    logMock.mockReset();
    requestLogMock.mockReset();
  });

  it("matches only the token endpoint", () => {
    expect(hook.matcher({ path: "/oauth2/token" } as never)).toBe(true);
    expect(hook.matcher({ path: "/oauth2/revoke" } as never)).toBe(false);
  });

  it("logs every request as it arrives", async () => {
    const body = { grant_type: "authorization_code", resource: RESOURCE };
    await run(body);
    expect(requestLogMock).toHaveBeenCalledExactlyOnceWith(body, headers);
  });

  it("logs a refresh and names the MCP server when the request names no resource", async () => {
    logMock.mockResolvedValue(undefined);
    const body = { grant_type: "refresh_token", refresh_token: "r", client_id: "c" };
    expect(await run(body)).toEqual({ context: { body: { ...body, resource: RESOURCE } } });
    expect(logMock).toHaveBeenCalledExactlyOnceWith("r");
  });

  it("leaves a code exchange that names a resource alone, and logs nothing for it", async () => {
    const other = "https://other.example.com/mcp";
    expect(await run({ grant_type: "authorization_code", resource: other })).toBeUndefined();
    expect(logMock).not.toHaveBeenCalled();
  });

  it.each([undefined, {}, { grant_type: 7, refresh_token: ["r"] }])(
    "reads a malformed body (%j) as naming nothing",
    async (body) => {
      expect(await run(body)).toBeUndefined();
      expect(logMock).not.toHaveBeenCalled();
    },
  );

  it("does not fail the request when the reuse lookup fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    logMock.mockRejectedValue(new Error("db down"));
    await expect(run({ grant_type: "refresh_token", refresh_token: "r" })).resolves.toEqual({
      context: { body: { grant_type: "refresh_token", refresh_token: "r", resource: RESOURCE } },
    });
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});

describe("the token answer hook", () => {
  const [hook] = oauthTokenRequest(RESOURCE).hooks.after;

  afterEach(() => resultLogMock.mockReset());

  it("matches only the token endpoint", () => {
    expect(hook.matcher({ path: "/oauth2/token" } as never)).toBe(true);
    expect(hook.matcher({ path: "/oauth2/revoke" } as never)).toBe(false);
  });

  it("logs what the provider answered", async () => {
    const returned = { access_token: "a" };
    const body = { grant_type: "authorization_code" };
    const headers = new Headers();
    await (hook.handler as unknown as (c: unknown) => Promise<unknown>)({
      body,
      headers,
      context: { returned },
    });
    expect(resultLogMock).toHaveBeenCalledExactlyOnceWith(returned, body, headers);
  });
});
