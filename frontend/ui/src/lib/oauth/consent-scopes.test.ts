import { describe, expect, it } from "vitest";
import { sharedConsentScopes } from "./consent-scopes";

describe("sharedConsentScopes", () => {
  it("grants nothing without a consent", () => {
    expect(sharedConsentScopes([])).toEqual([]);
  });

  it("grants a single consent's scopes", () => {
    expect(sharedConsentScopes([{ scopes: ["mcp:read", "mcp:write"] }])).toEqual([
      "mcp:read",
      "mcp:write",
    ]);
  });

  it("grants only the scopes every consent has", () => {
    expect(
      sharedConsentScopes([
        { scopes: ["mcp:read", "mcp:write", "offline_access"] },
        { scopes: ["offline_access", "mcp:read"] },
      ]),
    ).toEqual(["mcp:read", "offline_access"]);
  });

  it("drops a scope one consent lacks, whichever consent comes first", () => {
    const withWrite = { scopes: ["mcp:read", "mcp:write"] };
    const readOnly = { scopes: ["mcp:read"] };
    expect(sharedConsentScopes([withWrite, readOnly])).toEqual(["mcp:read"]);
    expect(sharedConsentScopes([readOnly, withWrite])).toEqual(["mcp:read"]);
  });
});
