import { describe, expect, it } from "vitest";
import { namesNoScope, oauthDefaultScope } from "./default-scope";

const READ = "mcp:read offline_access";
const [authorizeHook] = oauthDefaultScope().hooks.before;

// The hook is a middleware endpoint; called directly it runs the handler on the
// context given. End-to-end coverage is in provider-flow.integration.test.ts and
// provider-migration.db.test.ts.
const run = (context: Record<string, unknown>) =>
  (authorizeHook.handler as unknown as (c: unknown) => Promise<unknown>)({
    ...context,
    context: {},
  });

describe("the default scope", () => {
  it("watches only the authorize endpoint", () => {
    expect(authorizeHook.matcher({ path: "/oauth2/authorize" } as never)).toBe(true);
    for (const path of ["/oauth2/token", "/oauth2/register", "/oauth2/consent"]) {
      expect(authorizeHook.matcher({ path } as never)).toBe(false);
    }
  });

  it.each([
    ["names none", {}],
    ["is empty", { scope: "" }],
    ["is blank", { scope: "  " }],
  ])("is read access when the authorization %s", async (_, given) => {
    expect(await run({ method: "GET", query: { client_id: "c", ...given } })).toEqual({
      context: { query: { client_id: "c", scope: READ } },
    });
    expect(await run({ method: "POST", body: { client_id: "c", ...given } })).toEqual({
      context: { body: { client_id: "c", scope: READ } },
    });
  });

  it.each(["mcp:read mcp:write offline_access", "mcp:write", "mcp:read"])(
    "leaves a scope the assistant named (%s) as it is",
    async (scope) => {
      expect(await run({ method: "GET", query: { scope } })).toBeUndefined();
      expect(await run({ method: "POST", body: { scope } })).toBeUndefined();
    },
  );

  it("leaves a scope that isn't text for the provider to judge", () => {
    expect(namesNoScope(["mcp:read"])).toBe(false);
    expect(namesNoScope(null)).toBe(true);
  });
});
