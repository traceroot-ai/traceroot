import { describe, expect, it } from "vitest";
import { needsDefaultResource, oauthDefaultResource } from "./default-resource";

const RESOURCE = "https://mcp.example.com/mcp";
const [authorizeHook] = oauthDefaultResource(RESOURCE).hooks.before;

// The hook is a middleware endpoint; called directly it runs the handler on the
// context given. End-to-end coverage is in provider-flow.integration.test.ts.
const run = (context: Record<string, unknown>) =>
  (authorizeHook.handler as unknown as (c: unknown) => Promise<unknown>)({
    ...context,
    context: {},
  });

describe("the default MCP resource", () => {
  it("watches only the authorize endpoint", () => {
    expect(authorizeHook.matcher({ path: "/oauth2/authorize" } as never)).toBe(true);
    for (const path of ["/oauth2/token", "/oauth2/register", "/oauth2/consent"]) {
      expect(authorizeHook.matcher({ path } as never)).toBe(false);
    }
  });

  it("is added to an authorization that names no resource", async () => {
    expect(await run({ method: "GET", query: { client_id: "c" } })).toEqual({
      context: { query: { client_id: "c", resource: RESOURCE } },
    });
    expect(await run({ method: "POST", body: { client_id: "c" } })).toEqual({
      context: { body: { client_id: "c", resource: RESOURCE } },
    });
  });

  it("leaves a resource the client named for the provider to judge", async () => {
    const other = "https://other.example.com/mcp";
    expect(await run({ method: "GET", query: { resource: other } })).toBeUndefined();
    expect(needsDefaultResource("refresh_token", [other])).toBe(false);
  });

  it.each(["authorization_code", "refresh_token"])(
    "is needed by a %s request that names none",
    (grantType) => {
      expect(needsDefaultResource(grantType, undefined)).toBe(true);
      expect(needsDefaultResource(grantType, [])).toBe(true);
    },
  );

  it("is not needed by other grants", () => {
    expect(needsDefaultResource("client_credentials", undefined)).toBe(false);
    expect(needsDefaultResource(undefined, undefined)).toBe(false);
  });
});
