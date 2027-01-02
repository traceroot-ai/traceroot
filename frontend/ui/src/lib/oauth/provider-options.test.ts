import { describe, it, expect, vi, beforeEach } from "vitest";

const clearMock = vi.fn();
const readMock = vi.fn();
vi.mock("@/lib/oauth/project-selection", () => ({
  clearProjectSelection: (...args: unknown[]) => clearMock(...args),
  readProjectSelection: (...args: unknown[]) => readMock(...args),
}));

import { mcpOAuthProviderOptions } from "./provider-options";

const RESOURCE = "https://mcp.example.com/mcp";
const options = mcpOAuthProviderOptions(RESOURCE);
const session = { id: "sess-1" };

// The provider passes more context than these callbacks read.
const shouldRedirect = (s: object, isContinuation: boolean) =>
  options.postLogin.shouldRedirect({ session: s, isContinuation } as never);
const consentReferenceId = (s: object) =>
  options.postLogin.consentReferenceId({ session: s } as never);

beforeEach(() => {
  clearMock.mockReset();
  readMock.mockReset();
});

describe("mcpOAuthProviderOptions", () => {
  it("grants read access to the MCP server, and write access when the user allows changes", () => {
    expect(options.scopes).toEqual(["mcp:read", "mcp:write", "offline_access"]);
    expect(options.resources).toEqual([
      expect.objectContaining({ identifier: RESOURCE, allowedScopes: options.scopes }),
    ]);
    expect(options.clientRegistrationDefaultResources).toEqual([RESOURCE]);
    // A registering client cannot ask for more than the server grants, and
    // every client may ask for write access without registering again.
    expect(options.clientRegistrationAllowedScopes).toEqual(options.scopes);
    expect(options.clientRegistrationDefaultScopes).toEqual(options.scopes);
  });

  it("lists write access, so an assistant that reads only metadata can ask for it", () => {
    expect(options.advertisedMetadata.scopes_supported).toEqual([
      "mcp:read",
      "mcp:write",
      "offline_access",
    ]);
  });

  it("registers public clients dynamically", () => {
    expect(options.allowDynamicClientRegistration).toBe(true);
    expect(options.allowUnauthenticatedClientRegistration).toBe(true);
  });

  it("registers a loopback or custom-scheme client as native when it does not say", () => {
    expect(options.clientRegistrationDefaultApplicationType).toBe("infer");
  });

  it("rotates refresh tokens, replaying a lost response for an hour", () => {
    // Seconds. Registration, authorization and refresh run end to end in
    // provider-flow.integration.test.ts.
    expect(options.refreshTokenReuseInterval).toBe(3600);
  });

  describe("the project picker", () => {
    it("is shown on the first pass of every authorization, discarding an older choice", async () => {
      readMock.mockResolvedValue("p-old");

      expect(await shouldRedirect(session, false)).toBe(true);
      expect(clearMock).toHaveBeenCalledWith("sess-1");
    });

    it("lets the user through once a choice is on record", async () => {
      readMock.mockResolvedValue("p1");
      expect(await shouldRedirect(session, true)).toBe(false);
    });

    it("sends the user back when they continue without having chosen", async () => {
      readMock.mockResolvedValue(null);
      expect(await shouldRedirect(session, true)).toBe(true);
    });
  });

  describe("while a support employee is impersonating", () => {
    const impersonated = { id: "sess-1", impersonatedBy: "staff-1" };

    it("refuses to start an authorization, even one resumed after a sign-in", async () => {
      await expect(shouldRedirect(impersonated, false)).rejects.toThrow(/impersonation/i);
    });
  });

  describe("the consent reference", () => {
    it("is the project the user chose", async () => {
      readMock.mockResolvedValue("p1");
      expect(await consentReferenceId(session)).toBe("p1");
    });

    it("fails rather than consenting without a project", async () => {
      readMock.mockResolvedValue(null);
      await expect(consentReferenceId(session)).rejects.toThrow();
    });
  });

  describe("the access token", () => {
    it("carries the chosen project", () => {
      expect(options.customAccessTokenClaims({ referenceId: "p1", scopes: [] })).toEqual({
        project_id: "p1",
      });
    });

    it("carries no project when the consent has none, so the backend refuses it", () => {
      expect(options.customAccessTokenClaims({ scopes: [] })).toEqual({});
    });
  });
});
